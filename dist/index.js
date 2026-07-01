import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Aurora Borealis — volumetric ribbon curtains (ray-marched).

   Physics statement
     The aurora is ionised oxygen / nitrogen spiralling along Earth's
     magnetic field lines, emitting at characteristic transitions —
     green (O at 557.7 nm) low, magenta (N₂ at 427.8 nm) high. We don't
     simulate plasma; we render the *visual* result: tall translucent
     vertical curtains whose emission density is sampled from a 3D
     FBM-displaced ribbon field. Light from the curtain front
     accumulates along the view ray via emission-only volumetric
     integration (Beer-Lambert with σ→0, the transparent limit):
        I = Σ over march steps  density(x, y, z) · spectralColor(y) · dt
     Multiple stacked ribbon "sheets" at different depths produce the
     real layered curtain look — the front sheet over-occludes the
     back one along the view ray. This is the catalog entry for
     "Volumetric fog / god rays" applied to a structured emission field.

   Algorithm
     - Two curtain sheets at depth z = z_back / z_front, each defined by
       a vertical plane displaced in x by an FBM curve.
     - Per fragment, march 12 samples along the view direction between
       z_back and z_front; at each sample, evaluate ribbon density as a
       Gaussian transverse to the curtain core line, with FBM-modulated
       width and intensity to break up the silhouette.
     - Front sheet partially attenuates the back sheet ("self-occlusion"),
       which is what gives real curtain depth instead of a flat smear.
     - Spectral colour gradient (low/mid/high) maps along the ribbon's
       vertical position so emission stays physically motivated.
     - Bloom: add pow(density,0.6) tinted by the mid colour back into
       the frame as a soft halo.
     - Pointer and scroll BOTH drive parallax: pointer tilts the camera
       direction; scroll lifts the curtain ceiling. Both are exposed
       through `u_input` (wrapper maps active mode → input).

   References
     - Beer-Lambert / emission-absorption volume rendering (any volume
       rendering primer; iq's "Multi-pass volumetric clouds" shadertoy).
     - Multi-step non-linear hash for FBM (skill catalog).
     - Skill catalog: "Volumetric fog / god rays" applied to a structured
       emission field rather than uniform fog.

   Coordinate spaces
     fragCoord — pixel coords [0..res.x] x [0..res.y]
     fragUV    — aspect-corrected centred [-aspect/2..aspect/2] x [-0.5..0.5]
     world     — camera at (0,0,0); +z into the screen. Curtain plane
                 lives at z = depth (positive). xUV ≈ world.x / depth.
     u_input   — runtime input 0..1, top-left origin (Y is FLIPPED vs fragUV).
   ───────────────────────────────────────────────────────────────────────── */
const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

// Coordinate spaces:
//   fragCoord — pixel coords [0..res.x] x [0..res.y]
//   fragUV    — aspect-corrected centred [-aspect/2..aspect/2] x [-0.5..0.5]
//   world     — eye at (0,0,0); +z into the screen
//   u_input   — runtime input 0..1, top-left origin (Y FLIPPED vs fragUV)

uniform vec2  u_resolution;
uniform float u_time;
uniform vec2  u_input;
uniform float u_inputActive;
uniform float u_scrollY;          // 0..1, scroll progress through hero (or 0 when not scrolling)
uniform vec3  u_skyTop;
uniform vec3  u_skyBot;
uniform vec3  u_low;
uniform vec3  u_mid;
uniform vec3  u_high;
uniform float u_intensity;
uniform float u_ribbonHeight;
uniform float u_ribbonWidth;
uniform float u_windSpeed;
uniform float u_shimmer;
uniform float u_bloom;
uniform float u_starDensity;
uniform float u_parallax;

// Two-step non-linear hash. See skill catalog — replaces fract(sin*BIG)
// which has visible diagonal moire at large angles.
float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}

// PCG2D integer hash — used for the starfield (no float-precision drift).
float pcgHash(uvec2 v) {
	v = v * 1664525u + 1013904223u;
	v.x += v.y * 1664525u; v.y += v.x * 1664525u; v ^= (v >> 16u);
	v.x += v.y * 1664525u; v.y += v.x * 1664525u; v ^= (v >> 16u);
	return float(v.x) * (1.0 / 4294967295.0);
}

float vNoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i + vec2(0.0, 0.0));
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
	float v = 0.0, a = 0.5;
	for (int i = 0; i < 5; i++) {
		v += a * vNoise(p);
		p *= 2.07;
		a *= 0.5;
	}
	return v;
}

// Ribbon emission density at world point p for sheet index k.
//
// A real aurora isn't ONE centre line — it's a curtain of vertical
// ribbons of varying brightness along x. We model this as an FBM field
// in (x, y) whose frequency is heavily ANISOTROPIC: high along x, low
// along y. That stretches the noise pockets into long vertical streaks,
// which is what reads as "ribbons hanging down from the sky" instead
// of a horizontal smear. Plus a slow x-shift in y for the curtain's
// macro-fold (the big snake-like sway).
//
// Returns: emission density. Writes gradY (0 at top of curtain, 1 at
// bottom) for the caller to look up colour.
float ribbonDensity(vec3 p, float k, float ceilY, out float gradY) {
	float t = u_time * u_windSpeed;
	float phase = k * 4.71;

	// Macro snake — shifts the whole sheet left/right as a low-frequency
	// function of y. Small amplitude; we want vertical ribbons, not a
	// single sin-fold filling the frame.
	float snake = (fbm(vec2(p.y * 1.6 + phase + p.z * 0.5,
	                         t * 0.35 + k * 0.31)) - 0.5) * 0.6;
	float xShifted = p.x - snake;

	// Anisotropic FBM — high x frequency, low y frequency, slowly drifting.
	// Result: noise pockets shaped like vertical streaks. ribbonWidth
	// inversely controls the x frequency, so the slider really tunes
	// strand thickness.
	float xFreq = 7.0 / max(u_ribbonWidth * 0.9 + 0.06, 0.06);
	float yFreq = 1.2;
	vec2 nq = vec2(xShifted * xFreq + t * 0.20 + k * 13.0 + p.z * 1.3,
	               p.y * yFreq + t * 0.30 + k * 4.7);
	float streaks = fbm(nq);
	// Sharpen — bright pockets read as bright ribbons, dim pockets
	// disappear. Without this the field looks like soft FBM, not aurora.
	float streakSharp = pow(smoothstep(0.42, 0.95, streaks), 1.7);

	// Vertical extent: ribbons begin at the ceiling (HIGH on the screen,
	// so large positive fragUV.y) and hang DOWN (smaller fragUV.y) for
	// 'ribbonHeight' fragUV units.
	// WebGL fragUV.y convention here: gl_FragCoord.y is 0 at the BOTTOM
	// of the screen and grows upward, so fragUV.y > 0 = upper half.
	// Soft fade at the top edge, long dissolve at the bottom.
	float topFade  = smoothstep(ceilY + 0.04, ceilY - 0.06, p.y);
	float baseY    = ceilY - u_ribbonHeight;
	float baseFade = smoothstep(baseY - 0.04, baseY + 0.30, p.y);
	float vert = topFade * baseFade;

	// Shimmer — fine flicker on the ribbon. Multiplied by streakSharp so
	// it lives ON the ribbons, not floating in empty sky.
	float shim = fbm(vec2(xShifted * 32.0 + t * 1.6 + k * 9.0,
	                       p.y * 11.0 + t * 0.7));
	float shimAmt = (shim - 0.5) * 0.50 * streakSharp * u_shimmer;

	// Gradient: 0 at TOP of curtain (large p.y, high on screen), 1 at
	// BOTTOM of curtain (small p.y, low on screen). Used for low/mid/high
	// colour mix.
	gradY = clamp((ceilY - p.y) / max(u_ribbonHeight, 1e-3), 0.0, 1.0);

	return max(0.0, streakSharp * vert + shimAmt * vert);
}

void main() {
	vec2 res = u_resolution;
	vec2 fragUV = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);

	// Sky gradient — base layer, always present.
	float skyT = clamp(0.5 - fragUV.y, 0.0, 1.0);
	vec3 col = mix(u_skyTop, u_skyBot, skyT);

	// Starfield — only in the upper half (positive fragUV.y), before the
	// aurora draws on top.
	{
		float starH = smoothstep(-0.05, 0.45, fragUV.y);
		vec2 blocks = floor(gl_FragCoord.xy * 0.7);
		float s = pcgHash(uvec2(blocks));
		float bright = step(0.998, s) * starH;
		float twinkle = pcgHash(uvec2(blocks) ^ uvec2(uint(u_time * 0.6)));
		col += vec3(0.92, 0.95, 1.0) * bright * (0.45 + 0.55 * twinkle) * u_starDensity;
	}

	// ── Pointer + scroll parallax ──────────────────────────────────────
	// Pointer tilts the view direction (camera ray angle). u_input.y is
	// 0 at the TOP of the hero (top-left origin), which is FLIPPED vs
	// fragUV.y here, so we negate it to make pointer-up lift the curtain.
	// Scroll progress is wired separately into ceilY above so the curtain
	// gently lifts/lowers as the user scrolls through the page.
	float inActive = step(0.5, u_inputActive);
	vec2 ptr = (u_input - 0.5) * 2.0;
	float parX = ptr.x * u_parallax * 0.16 * inActive;
	float parY = -ptr.y * u_parallax * 0.10 * inActive;   // negate Y flip

	// ── Ray march the volumetric curtain ───────────────────────────────
	// Camera at origin, ribbon plane lives at z in [zBack, zFront].
	// We march from front (smaller z) to back (larger z) so the front
	// sheet correctly self-occludes the back. Emission accumulates with
	// a faint extinction proxy (1 - transmittance) per step.
	//
	// xWorld = fragUV.x * z + camera shift from pointer parallax.
	// yWorld = (fragUV.y + parY) * z   (uniform vertical scale per depth)
	// At z=1 (the curtain plane) world is 1-to-1 with fragUV.
	const int STEPS = 14;
	float zFront = 0.85;
	float zBack  = 1.45;
	float dt = (zBack - zFront) / float(STEPS);

	// Ceiling of the curtain in fragUV.y. WebGL convention here:
	// fragUV.y > 0 = TOP of screen. The curtain hangs DOWN from a
	// ceiling near the top, so we put ceilY at +0.42 (just below the
	// top edge). ribbonHeight controls how far DOWN the curtain extends.
	// Default ribbonHeight=0.55 → baseY = 0.42 - 0.55 = -0.13, so the
	// curtain occupies the upper 60% of the frame.
	// Scroll lift moves the ceiling up/down as the user scrolls through
	// the hero. scrollLift > 0 = lift the ceiling toward the top.
	float ceilY = 0.42 + (u_scrollY - 0.5) * 0.16 * u_parallax;

	// Two sheets — k = 0 (front) and k = 1 (back). Iterating outside the
	// march so the dt is shared and self-occlusion is correct.
	vec3 auroraColAccum = vec3(0.0);
	float transmittance = 1.0;
	float coreAccum = 0.0;

	for (int s = 0; s < STEPS; s++) {
		float z = zFront + (float(s) + 0.5) * dt;
		// Per-pixel jitter to break up ring artefacts from low STEPS.
		float jit = (hash21(gl_FragCoord.xy + float(s) * 19.3) - 0.5) * dt * 0.4;
		float zj = z + jit;

		// Convert fragUV → world at depth zj, plus pointer x-shift.
		// Pointer x-shift grows with depth (back sheet shifts more) —
		// classic parallax. Scroll lift was already folded into parY.
		vec3 p = vec3(fragUV.x * zj + parX * zj,
		              fragUV.y + parY,
		              zj);

		// Sample BOTH sheets at this step. k=0 is the front sheet; k=1
		// is the back sheet drifting slightly differently. Their densities
		// add (translucent), but the front partially extinguishes light
		// from later steps via 'transmittance' below.
		float gradY0;
		float d0 = ribbonDensity(p, 0.0, ceilY, gradY0);
		float gradY1;
		float d1 = ribbonDensity(p + vec3(0.3, 0.05, 0.0), 1.0,
		                          ceilY - 0.04, gradY1);
		float dens = d0 + d1 * 0.85;

		// Vertical spectral colour. Aurora physics:
		//   bottom of curtain → green (O 557.7 nm, low altitude)
		//   top of curtain → magenta / violet (N₂ 427 nm, high altitude)
		// gradY = 0 at TOP, 1 at BOTTOM (see ribbonDensity). Map so the
		// high colour dominates at small gradY and low colour at large gradY.
		float gradY = mix(gradY0, gradY1, 0.5);
		vec3 cHigh = mix(u_high, u_mid, smoothstep(0.0, 0.55, gradY));
		vec3 cRib  = mix(cHigh, u_low, smoothstep(0.45, 1.0, gradY));

		// Emission contribution = density * spectrum * step length * transmittance.
		auroraColAccum += cRib * dens * dt * transmittance * 6.0;
		coreAccum      += dens * dt;

		// Beer-Lambert: σ derived from density. Aurora is mostly transparent
		// so we keep extinction low — the curtain shouldn't completely
		// occlude the sky behind it.
		transmittance *= exp(-dens * dt * 1.4);
		if (transmittance < 0.02) break;
	}

	auroraColAccum *= u_intensity;
	// Soft bloom: re-add the accumulated emission as a low-frequency halo
	// tinted by the mid colour. pow(.6) keeps the brightest regions
	// dominant while letting dimmer regions still contribute.
	auroraColAccum += pow(coreAccum, 0.6) * mix(u_low, u_high, 0.5) * 0.22 * u_bloom;

	// Attenuate sky behind the curtain by what transmittance the march
	// left us with. The aurora plus this gives correct "see the sky
	// through translucent ribbons" rather than additive smear over sky.
	col = col * mix(1.0, transmittance, 0.55) + auroraColAccum;

	// Vignette + horizon darkening for cinematic feel. fragUV.y < 0 is
	// the LOWER half of the screen; darken it slightly to anchor the
	// curtain visually at the top.
	float r = length(fragUV);
	col *= 1.0 - smoothstep(0.55, 1.55, r) * 0.45;
	float floor_ = smoothstep(0.0, -0.5, fragUV.y);   // 0 at top, 1 at bottom
	col *= 1.0 - floor_ * 0.18;

	// Grain — PCG mix across both axes after the multiply (skill catalog).
	uvec2 g = uvec2(gl_FragCoord.xy) ^ uvec2(uint(u_time * 71.41));
	g = g * 1664525u + 1013904223u;
	g.x += g.y * 1664525u; g.y += g.x * 1664525u; g ^= (g >> 16u);
	col += (float(g.x & 0xFFu) / 255.0 - 0.5) * 0.010;

	outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
function parseHex(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        console.error('[aurora-borealis] compile failed:', err);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
function AuroraHero(props) {
    const { size, input, reducedMotion, skyTopColor = '#02030d', skyBottomColor = '#08102a', lowColor = '#19f0a8', midColor = '#5cf2ff', highColor = '#c98bff', intensity = 0.55, ribbonHeight = 0.55, ribbonWidth = 0.18, windSpeed = 0.25, shimmer = 1, bloom = 0.4, starDensity = 1, parallax = 0.5, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', { antialias: false, alpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const program = gl.createProgram();
            gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
                console.error('[aurora-borealis] link failed:', gl.getProgramInfoLog(program));
                throw new Error('link');
            }
            programRef.current = program;
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(program, 'a_position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            for (const name of [
                'u_resolution', 'u_time', 'u_input', 'u_inputActive', 'u_scrollY',
                'u_skyTop', 'u_skyBot', 'u_low', 'u_mid', 'u_high',
                'u_intensity', 'u_ribbonHeight', 'u_ribbonWidth', 'u_windSpeed',
                'u_shimmer', 'u_bloom', 'u_starDensity', 'u_parallax',
            ]) {
                uRef.current[name] = gl.getUniformLocation(program, name);
            }
            gl.useProgram(program);
        }
        catch {
            /* fall through */
        }
    }, []);
    React.useEffect(() => {
        const canvas = canvasRef.current;
        const gl = glRef.current;
        if (!canvas || !gl)
            return;
        // 0.8× render scale — the volumetric march is fill-rate bound.
        const dpr = Math.min(size.dpr, 1.5) * 0.85;
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const effSpeed = reducedMotion ? 0 : 1;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current;
        const program = programRef.current;
        const canvas = canvasRef.current;
        if (!gl || !program || !canvas)
            return;
        const u = uRef.current;
        const [stR, stG, stB] = parseHex(skyTopColor);
        const [sbR, sbG, sbB] = parseHex(skyBottomColor);
        const [lR, lG, lB] = parseHex(lowColor);
        const [mR, mG, mB] = parseHex(midColor);
        const [hR, hG, hB] = parseHex(highColor);
        gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
        gl.uniform1f(u.u_time, elapsed * effSpeed);
        // u_input.y is FLIPPED relative to fragUV — pass as-is; the shader's
        // (u_input - 0.5)*2 mapping is already coordinate-agnostic here.
        gl.uniform2f(u.u_input, input.x, input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        // Pure scroll progress: layered ON TOP of pointer parallax so both
        // can drive the curtain together. props.scroll may be undefined on
        // non-scroll-tracked instances; default to 0.5 (neutral lift).
        const scrollY = props.scroll?.progress ?? 0.5;
        gl.uniform1f(u.u_scrollY, scrollY);
        gl.uniform3f(u.u_skyTop, stR, stG, stB);
        gl.uniform3f(u.u_skyBot, sbR, sbG, sbB);
        gl.uniform3f(u.u_low, lR, lG, lB);
        gl.uniform3f(u.u_mid, mR, mG, mB);
        gl.uniform3f(u.u_high, hR, hG, hB);
        gl.uniform1f(u.u_intensity, intensity);
        gl.uniform1f(u.u_ribbonHeight, ribbonHeight);
        gl.uniform1f(u.u_ribbonWidth, ribbonWidth);
        gl.uniform1f(u.u_windSpeed, windSpeed);
        gl.uniform1f(u.u_shimmer, shimmer);
        gl.uniform1f(u.u_bloom, bloom);
        gl.uniform1f(u.u_starDensity, starDensity);
        gl.uniform1f(u.u_parallax, parallax);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { background: skyBottomColor }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-aurora-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { children: content.node })] }));
}
export default function AuroraBorealis(props) {
    return _jsx(CrazyGLWrapper, { hero: AuroraHero, metadata: metadata, ...props });
}
export { metadata };
