// The Agora — GLSL shaders for the orbs and particles.
// Kept in a separate module so the renderer code stays readable.

// ---------------------------------------------------------------------------
// ORB shader — a hollow-looking sphere with fresnel rim, noise displacement,
// and a pulsing core that reacts to the agent's current "energy" uniform.
// ---------------------------------------------------------------------------

export const ORB_VERT = /* glsl */`
  uniform float uTime;
  uniform float uEnergy;     // 0..1, current speaking intensity
  uniform float uSpeaking;   // 0..1, 1 while this agent has the floor
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec3 vViewDir;
  varying float vDisplace;

  // Classic 3d noise (Ashima simplex, trimmed)
  vec3 mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
  vec4 mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
  vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
  vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
  float snoise(vec3 v){
    const vec2 C=vec2(1.0/6.0,1.0/3.0);const vec4 D=vec4(0.0,0.5,1.0,2.0);
    vec3 i=floor(v+dot(v,C.yyy));vec3 x0=v-i+dot(i,C.xxx);
    vec3 g=step(x0.yzx,x0.xyz);vec3 l=1.0-g;vec3 i1=min(g.xyz,l.zxy);vec3 i2=max(g.xyz,l.zxy);
    vec3 x1=x0-i1+C.xxx;vec3 x2=x0-i2+C.yyy;vec3 x3=x0-D.yyy;
    i=mod289(i);
    vec4 p=permute(permute(permute(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
    float n_=0.142857142857;vec3 ns=n_*D.wyz-D.xzx;
    vec4 j=p-49.0*floor(p*ns.z*ns.z);
    vec4 x_=floor(j*ns.z);vec4 y_=floor(j-7.0*x_);
    vec4 x=x_*ns.x+ns.yyyy;vec4 y=y_*ns.x+ns.yyyy;vec4 h=1.0-abs(x)-abs(y);
    vec4 b0=vec4(x.xy,y.xy);vec4 b1=vec4(x.zw,y.zw);
    vec4 s0=floor(b0)*2.0+1.0;vec4 s1=floor(b1)*2.0+1.0;vec4 sh=-step(h,vec4(0.0));
    vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
    vec3 p0=vec3(a0.xy,h.x);vec3 p1=vec3(a0.zw,h.y);vec3 p2=vec3(a1.xy,h.z);vec3 p3=vec3(a1.zw,h.w);
    vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
    p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
    vec4 m=max(0.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0);m=m*m;
    return 42.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
  }

  void main(){
    float n = snoise(normal * 1.8 + uTime * 0.35);
    float pulse = 0.5 + 0.5 * sin(uTime * 2.5 + n * 2.0);
    float amp = 0.08 + uEnergy * 0.18 + uSpeaking * 0.25 * pulse;
    vDisplace = n;
    vec3 displaced = position + normal * n * amp;
    vec4 mv = modelViewMatrix * vec4(displaced, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vWorldPos = (modelMatrix * vec4(displaced, 1.0)).xyz;
    vViewDir = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

export const ORB_FRAG = /* glsl */`
  uniform vec3 uColor;
  uniform float uTime;
  uniform float uEnergy;
  uniform float uSpeaking;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying float vDisplace;

  void main(){
    float fres = pow(1.0 - max(dot(normalize(vNormal), normalize(vViewDir)), 0.0), 2.2);
    vec3 core = uColor * (0.55 + 0.45 * vDisplace + uEnergy * 0.6);
    vec3 rim  = uColor * (1.4 + uSpeaking * 1.6);
    vec3 col  = mix(core, rim, fres);
    // subtle inner sparkle
    col += uColor * 0.25 * (0.5 + 0.5 * sin(vDisplace * 12.0 + uTime * 4.0));
    // HDR-ish for bloom (or at least vibrancy)
    col *= 1.3 + uSpeaking * 0.9;
    gl_FragColor = vec4(col, 0.92);
  }
`;

// ---------------------------------------------------------------------------
// PARTICLE shader — each particle has a start/end position, a spawn time,
// and a lifetime. The vertex shader computes its current position along a
// curved path (bezier-like) at the current uTime. Points shrink/grow over
// their life and draw as soft disks in the fragment shader.
// ---------------------------------------------------------------------------

export const PARTICLE_VERT = /* glsl */`
  uniform float uTime;
  uniform float uPixelRatio;

  attribute vec3 aStart;
  attribute vec3 aEnd;
  attribute vec3 aCtrl;   // bezier control point
  attribute float aSpawn;
  attribute float aLife;
  attribute float aSize;
  attribute vec3 aColor;

  varying vec3 vColor;
  varying float vAlpha;

  void main(){
    float t = (uTime - aSpawn) / aLife;
    if (t < 0.0 || t > 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // cull offscreen
      gl_PointSize = 0.0;
      vAlpha = 0.0;
      return;
    }
    // quadratic bezier
    float u = 1.0 - t;
    vec3 pos = u*u*aStart + 2.0*u*t*aCtrl + t*t*aEnd;

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    float envelope = sin(t * 3.14159);
    gl_PointSize = aSize * envelope * uPixelRatio * (280.0 / -mv.z);
    vColor = aColor;
    vAlpha = envelope;
  }
`;

export const PARTICLE_FRAG = /* glsl */`
  varying vec3 vColor;
  varying float vAlpha;
  void main(){
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.0, d) * vAlpha;
    // core bright, rim color
    vec3 col = vColor * (0.6 + 0.9 * smoothstep(0.5, 0.0, d));
    gl_FragColor = vec4(col, a);
  }
`;

// ---------------------------------------------------------------------------
// STARFIELD — slow drift of background stars.
// ---------------------------------------------------------------------------

export const STAR_VERT = /* glsl */`
  uniform float uTime;
  uniform float uPixelRatio;
  attribute float aSize;
  varying float vSize;
  void main(){
    vec3 p = position;
    p.x += sin(uTime * 0.05 + p.y * 0.1) * 0.2;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uPixelRatio * (220.0 / -mv.z);
    vSize = aSize;
  }
`;

export const STAR_FRAG = /* glsl */`
  varying float vSize;
  void main(){
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.0, d);
    gl_FragColor = vec4(vec3(0.85, 0.9, 1.0) * a, a * 0.9);
  }
`;
