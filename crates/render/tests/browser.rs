//! Browser shader checks.
//!
//! Native wgpu compiles WGSL with naga, but a browser compiles it itself:
//! Chrome and Edge with Tint, through WebGPU, and every browser through
//! GLSL ES 3.0 for WebGL2. Some rules only the browser enforces, and a shader
//! that breaks one is thrown out whole, leaving a black screen while every
//! native test passes. These tests hold each shader to those rules:
//!
//! * it parses and validates as WGSL with no capabilities beyond core
//!   WebGPU (naga also rejects WGSL's reserved words, as Tint does);
//! * screen-space derivatives (`dpdx`, `dpdy`, `fwidth` and texture samples
//!   that pick their own mip level) run only in uniform control flow. Tint
//!   rejects the module otherwise; naga skips this check for fragment
//!   shaders, so it is done here on naga's IR, using naga's own per-value
//!   uniformity. It is stricter than Tint (local variables always count as
//!   non-uniform), so it can refuse a shader Tint would take, never the
//!   other way round;
//! * every entry point translates to GLSL ES 3.0 the way wgpu's WebGL2
//!   backend does it.

use naga::back::glsl;
use naga::valid::{Capabilities, FunctionInfo, ModuleInfo, ValidationFlags, Validator};
use naga::{Block, Expression, Function, Handle, Module, SampleLevel, ShaderStage, Statement};

const COMMON: &str = include_str!("../src/shaders/common.wgsl");

/// Each shader as the renderer builds it (`module` in renderer.rs).
fn shaders() -> Vec<(&'static str, String)> {
    let with_common = |src: &str| format!("{COMMON}\n{src}");
    vec![
        (
            "world",
            with_common(include_str!("../src/shaders/world.wgsl")),
        ),
        (
            "bike",
            with_common(include_str!("../src/shaders/bike.wgsl")),
        ),
        ("sky", with_common(include_str!("../src/shaders/sky.wgsl"))),
        (
            "particle",
            with_common(include_str!("../src/shaders/particle.wgsl")),
        ),
        ("post", include_str!("../src/shaders/post.wgsl").to_string()),
    ]
}

fn load(name: &str, src: &str) -> (Module, ModuleInfo) {
    let module = naga::front::wgsl::parse_str(src)
        .unwrap_or_else(|e| panic!("{name}: {}", e.emit_to_string(src)));
    let info = Validator::new(ValidationFlags::all(), Capabilities::empty())
        .validate(&module)
        .unwrap_or_else(|e| panic!("{name}: {}", e.emit_to_string(src)));
    (module, info)
}

fn non_uniform(info: &FunctionInfo, e: Handle<Expression>) -> bool {
    info[e].uniformity.non_uniform_result.is_some()
}

fn needs_uniform(e: &Expression) -> bool {
    match e {
        Expression::Derivative { .. } => true,
        Expression::ImageSample { level, .. } => {
            matches!(level, SampleLevel::Auto | SampleLevel::Bias(_))
        }
        _ => false,
    }
}

struct Walk<'a> {
    module: &'a Module,
    /// Helper functions that take derivatives, directly or through a call.
    derivs: &'a [bool],
    out: Vec<String>,
}

impl Walk<'_> {
    /// Walks `block`, whose control flow is non-uniform when `nu`. Returns
    /// whether a non-uniform return, discard, break or continue happened in
    /// it, which leaves everything after it non-uniform.
    fn block(
        &mut self,
        f: &Function,
        fi: &FunctionInfo,
        at: &str,
        block: &Block,
        mut nu: bool,
    ) -> bool {
        let mut diverged = false;
        for stmt in block.iter() {
            match stmt {
                Statement::Emit(range) => {
                    for h in range.clone() {
                        if nu && needs_uniform(&f.expressions[h]) {
                            self.out.push(format!(
                                "{at}: derivative or implicit-level sample in \
                                 non-uniform control flow: {:?}",
                                f.expressions[h]
                            ));
                        }
                    }
                }
                Statement::Call { function, .. } => {
                    if nu && self.derivs[function.index()] {
                        let callee = self.module.functions[*function]
                            .name
                            .clone()
                            .unwrap_or_default();
                        self.out.push(format!(
                            "{at}: calls `{callee}`, which takes derivatives, \
                             in non-uniform control flow"
                        ));
                    }
                }
                Statement::Block(b) => {
                    if self.block(f, fi, at, b, nu) {
                        diverged = true;
                        nu = true;
                    }
                }
                Statement::If {
                    condition,
                    accept,
                    reject,
                } => {
                    let inner = nu || non_uniform(fi, *condition);
                    let a = self.block(f, fi, at, accept, inner);
                    let r = self.block(f, fi, at, reject, inner);
                    if a || r {
                        diverged = true;
                        nu = true;
                    }
                }
                Statement::Switch { selector, cases } => {
                    let inner = nu || non_uniform(fi, *selector);
                    let mut any = false;
                    for c in cases {
                        any |= self.block(f, fi, at, &c.body, inner);
                    }
                    if any {
                        diverged = true;
                        nu = true;
                    }
                }
                Statement::Loop {
                    body,
                    continuing,
                    break_if,
                } => {
                    // Iterations part ways at any non-uniform exit, so if
                    // there is one the whole loop is non-uniform.
                    let mut probe = Walk {
                        module: self.module,
                        derivs: self.derivs,
                        out: Vec::new(),
                    };
                    let exits = probe.block(f, fi, at, body, nu)
                        | probe.block(f, fi, at, continuing, nu)
                        | break_if.is_some_and(|b| non_uniform(fi, b));
                    let inner = nu || exits;
                    self.block(f, fi, at, body, inner);
                    self.block(f, fi, at, continuing, inner);
                    if exits {
                        diverged = true;
                        nu = true;
                    }
                }
                Statement::Return { .. }
                | Statement::Kill
                | Statement::Break
                | Statement::Continue
                    if nu =>
                {
                    return true;
                }
                _ => {}
            }
        }
        diverged
    }
}

/// Which helper functions take derivatives, directly or through calls.
fn derivative_users(module: &Module) -> Vec<bool> {
    fn calls(block: &Block, out: &mut Vec<usize>) {
        for stmt in block.iter() {
            match stmt {
                Statement::Call { function, .. } => out.push(function.index()),
                Statement::Block(b) => calls(b, out),
                Statement::If { accept, reject, .. } => {
                    calls(accept, out);
                    calls(reject, out);
                }
                Statement::Switch { cases, .. } => {
                    cases.iter().for_each(|c| calls(&c.body, out));
                }
                Statement::Loop {
                    body, continuing, ..
                } => {
                    calls(body, out);
                    calls(continuing, out);
                }
                _ => {}
            }
        }
    }
    let funcs: Vec<&Function> = module.functions.iter().map(|(_, f)| f).collect();
    let mut uses: Vec<bool> = funcs
        .iter()
        .map(|f| f.expressions.iter().any(|(_, e)| needs_uniform(e)))
        .collect();
    let callees: Vec<Vec<usize>> = funcs
        .iter()
        .map(|f| {
            let mut v = Vec::new();
            calls(&f.body, &mut v);
            v
        })
        .collect();
    loop {
        let mut changed = false;
        for i in 0..funcs.len() {
            if !uses[i] && callees[i].iter().any(|&c| uses[c]) {
                uses[i] = true;
                changed = true;
            }
        }
        if !changed {
            return uses;
        }
    }
}

fn uniformity_violations(name: &str, src: &str) -> Vec<String> {
    let (module, info) = load(name, src);
    let derivs = derivative_users(&module);
    let mut w = Walk {
        module: &module,
        derivs: &derivs,
        out: Vec::new(),
    };
    // Entry points start in uniform control flow.
    for (i, ep) in module.entry_points.iter().enumerate() {
        let at = format!("{name}::{}", ep.name);
        let fi = info.get_entry_point(i);
        w.block(&ep.function, fi, &at, &ep.function.body, false);
    }
    // A helper's own branches and loops count too (its arguments count as
    // non-uniform, which is stricter than Tint).
    for (h, f) in module.functions.iter() {
        if derivs[h.index()] {
            let at = format!("{name}::{}", f.name.clone().unwrap_or_default());
            w.block(f, &info[h], &at, &f.body, false);
        }
    }
    w.out
}

#[test]
fn shaders_validate_as_core_webgpu_wgsl() {
    for (name, src) in shaders() {
        let (module, _) = load(name, &src);
        assert!(!module.entry_points.is_empty(), "{name}: no entry points");
    }
}

#[test]
fn derivatives_stay_in_uniform_control_flow() {
    let bad: Vec<String> = shaders()
        .iter()
        .flat_map(|(name, src)| uniformity_violations(name, src))
        .collect();
    assert!(
        bad.is_empty(),
        "the browser's WebGPU compiler would reject:\n{}",
        bad.join("\n")
    );
}

#[test]
fn the_uniformity_check_catches_what_tint_rejects() {
    let head = "@group(0) @binding(0) var t: texture_2d<f32>;\n\
                @group(0) @binding(1) var s: sampler;\n";
    let bad = [
        // A derivative under a branch on a varying: the bug that blanked
        // the screen.
        "@fragment fn f(@location(0) x: f32) -> @location(0) vec4<f32> {
            var c = 0.0;
            if (x > 0.5) { c = fwidth(x); }
            return vec4<f32>(c);
        }",
        // After a non-uniform early return.
        "@fragment fn f(@location(0) x: f32) -> @location(0) vec4<f32> {
            if (x > 0.5) { return vec4<f32>(1.0); }
            return vec4<f32>(dpdx(x));
        }",
        // An implicit-level sample after a discard.
        "@fragment fn f(@location(0) x: f32) -> @location(0) vec4<f32> {
            if (x > 0.5) { discard; }
            return textureSample(t, s, vec2<f32>(x));
        }",
        // Through a helper.
        "fn w(x: f32) -> f32 { return fwidth(x); }
        @fragment fn f(@location(0) x: f32) -> @location(0) vec4<f32> {
            var c = 0.0;
            if (x > 0.5) { c = w(x); }
            return vec4<f32>(c);
        }",
        // Inside a loop with a non-uniform exit.
        "@fragment fn f(@location(0) x: f32) -> @location(0) vec4<f32> {
            var c = 0.0;
            loop {
                c = c + fwidth(x);
                if (c > x) { break; }
            }
            return vec4<f32>(c);
        }",
    ];
    for src in bad {
        let src = format!("{head}{src}");
        assert!(
            !uniformity_violations("t", &src).is_empty(),
            "missed:\n{src}"
        );
    }
    let ok = "@fragment fn f(@location(0) x: f32) -> @location(0) vec4<f32> {
            let w = fwidth(x);
            let c = textureSample(t, s, vec2<f32>(x));
            var n = 0.0;
            if (x > 0.25) { n = 1.0; }
            if (x > 0.5) { return c; }
            return vec4<f32>(w + n) + textureSampleLevel(t, s, vec2<f32>(x), 0.0);
        }";
    let errs = uniformity_violations("t", &format!("{head}{ok}"));
    assert!(errs.is_empty(), "{errs:?}");
}

#[test]
fn every_entry_point_translates_to_webgl2_glsl() {
    for (name, src) in shaders() {
        let (module, info) = load(name, &src);
        // Slots per resource kind, as wgpu's GLES backend hands them out.
        let mut binding_map = glsl::BindingMap::default();
        let (mut samplers, mut textures, mut uniforms) = (0u8, 0u8, 0u8);
        for (_, var) in module.global_variables.iter() {
            let Some(rb) = var.binding else {
                continue;
            };
            let counter = match module.types[var.ty].inner {
                naga::TypeInner::Sampler { .. } => &mut samplers,
                naga::TypeInner::Image { .. } => &mut textures,
                _ => &mut uniforms,
            };
            binding_map.insert(rb, *counter);
            *counter += 1;
        }
        let options = glsl::Options {
            version: glsl::Version::Embedded {
                version: 300,
                is_webgl: true,
            },
            // WebGL2 has no shadow-sampler LOD extension, so wgpu leaves
            // TEXTURE_SHADOW_LOD off there.
            writer_flags: glsl::WriterFlags::ADJUST_COORDINATE_SPACE
                | glsl::WriterFlags::FORCE_POINT_SIZE,
            binding_map,
            zero_initialize_workgroup_memory: true,
        };
        for ep in &module.entry_points {
            let at = format!("{name}::{}", ep.name);
            assert!(
                matches!(ep.stage, ShaderStage::Vertex | ShaderStage::Fragment),
                "{at}: WebGL2 has no compute shaders"
            );
            let pipeline = glsl::PipelineOptions {
                shader_stage: ep.stage,
                entry_point: ep.name.clone(),
                multiview: None,
            };
            let mut out = String::new();
            let mut writer = glsl::Writer::new(
                &mut out,
                &module,
                &info,
                &options,
                &pipeline,
                naga::proc::BoundsCheckPolicies::default(),
            )
            .unwrap_or_else(|e| panic!("{at}: {e}"));
            writer.write().unwrap_or_else(|e| panic!("{at}: {e}"));
            assert!(out.starts_with("#version 300 es"), "{at}");
        }
    }
}

#[test]
fn render_targets_use_formats_core_webgpu_guarantees() {
    use wgpu::{
        Features, TextureFormat as F, TextureFormatFeatureFlags as Flag, TextureUsages as U,
    };
    // (format, what the renderer does with it, needs filtering, needs blending)
    let targets = [
        // HDR scene and bloom chain: drawn into, blended (particles) and
        // sampled with a filtering sampler.
        (F::Rgba16Float, true, true),
        // The 8-bit fallback when the adapter can't render or filter
        // Rgba16Float, and the LDR target before the final composite.
        (F::Rgba8Unorm, true, true),
        // Depth buffer and the sun's shadow map (sampled for comparison).
        (F::Depth32Float, false, false),
    ];
    for (format, filter, blend) in targets {
        // No optional features: what every WebGPU browser must support.
        let g = format.guaranteed_format_features(Features::empty());
        assert!(
            g.allowed_usages
                .contains(U::RENDER_ATTACHMENT | U::TEXTURE_BINDING),
            "{format:?} can't be both drawn into and sampled in core WebGPU"
        );
        if filter {
            assert!(g.flags.contains(Flag::FILTERABLE), "{format:?} filtering");
        }
        if blend {
            assert!(g.flags.contains(Flag::BLENDABLE), "{format:?} blending");
        }
    }
}
