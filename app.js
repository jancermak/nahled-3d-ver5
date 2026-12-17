import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const $ = (s) => document.querySelector(s);
const stav = (t) => ($("#stav").textContent = t);
let klic = null;

// ---------- desifrovani (AES-256-GCM, klic z hesla pres PBKDF2) ----------
async function odemkni(heslo) {
  const info = await (await fetch("data/klic.json", { cache: "no-cache" })).json();
  const sul = Uint8Array.from(atob(info.sul), (c) => c.charCodeAt(0));
  const zaklad = await crypto.subtle.importKey("raw", new TextEncoder().encode(heslo.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  klic = await crypto.subtle.deriveKey({ name: "PBKDF2", salt: sul, iterations: info.iterace, hash: "SHA-256" },
    zaklad, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  return JSON.parse(new TextDecoder().decode(await nacti("obsah.json", info.verze)));
}
async function nacti(jmeno, verze) {
  const r = await fetch(`data/${jmeno}.bin?v=${verze}`);
  if (!r.ok) throw new Error("Chybí soubor " + jmeno);
  const b = new Uint8Array(await r.arrayBuffer());
  const gz = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, klic, b.subarray(12));
  return new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

$("#formular").addEventListener("submit", async (e) => {
  e.preventDefault();
  stav("Ověřuji heslo…");
  let obsah;
  try {
    obsah = await odemkni($("#heslo").value);
  } catch (err) {
    stav(err.name === "OperationError" ? "Nesprávné heslo." : "Nepodařilo se načíst data.");
    return;
  }
  $("#formular button").disabled = true;
  try {
    await spust(obsah);
    $("#brana").hidden = true;
  } catch (err) {
    console.error(err);
    stav("Model se nepodařilo zobrazit: " + err.message);
    $("#formular button").disabled = false;
  }
});

// ---------- 3D ----------
const zBlenderu = ([x, y, z]) => new THREE.Vector3(x, z, -y);   // Blender ma osu Z nahoru

async function spust(obsah) {
  stav("Načítám model…");
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0d10);
  scene.fog = new THREE.Fog(0x0b0d10, 28, 60);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.35;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x30343a, 0.9));
  const svetlo = (pos, sila, stiny) => {
    const l = new THREE.DirectionalLight(0xffffff, sila);
    l.position.copy(zBlenderu(pos));
    l.target.position.copy(zBlenderu([3, 3, 1]));
    if (stiny) {
      l.castShadow = true;
      l.shadow.mapSize.set(2048, 2048);
      Object.assign(l.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 30 });
      l.shadow.bias = -0.0004; l.shadow.normalBias = 0.02; l.shadow.radius = 4;
    }
    scene.add(l, l.target);
  };
  svetlo([1.0, -6, 9], 1.3, true);
  svetlo([11, 2, 5], 0.5);
  svetlo([-5, 8, 5], 0.4);

  const podlaha = new THREE.Mesh(new THREE.CircleGeometry(40, 64), new THREE.MeshStandardMaterial({ color: 0x14171b, roughness: 0.65 }));
  podlaha.rotation.x = -Math.PI / 2; podlaha.position.set(3, -0.005, -3); podlaha.receiveShadow = true;
  scene.add(podlaha);

  const data = await nacti("model.glb", obsah.verze);
  const gltf = await new GLTFLoader().parseAsync(data, "");

  stav("Načítám grafiku…");
  const nactiSadu = async (sada) => {
  const textury = {};
  await Promise.all(Object.entries(sada.textury).map(async ([material, soubor]) => {
    const blob = new Blob([await nacti(soubor, obsah.verze)], { type: "image/webp" });
    const url = URL.createObjectURL(blob);
    const t = await new THREE.TextureLoader().loadAsync(url);
    URL.revokeObjectURL(url);
    t.flipY = false; t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    textury[material] = t;
  }));
  return textury;
  };
  const sady = new Map();               // kazda verze grafiky se stahne jen jednou
  const sada = (v) => {
    if (!sady.has(v.id)) sady.set(v.id, nactiSadu(v).catch((e) => { sady.delete(v.id); throw e; }));
    return sady.get(v.id);
  };
  const textury = await sada(obsah.grafiky[0]);
  const potisky = [];

  const skupiny = {};
  for (const jmeno of ["stanek", "horni", "postavy", "sloup", "pult"]) skupiny[jmeno] = gltf.scene.getObjectByName(jmeno);
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = o.receiveShadow = true;
    const m = o.material;
    if (textury[m.name]) {
      m.map = textury[m.name];
      potisky.push(m);
      m.color.set(0xffffff); m.roughness = 0.8; m.metalness = 0;
      m.transparent = false; m.needsUpdate = true;
      m.polygonOffset = true; m.polygonOffsetFactor = -1;
      o.castShadow = false;
    }
  });
  // horni konstrukce nevrha stin, jinak by zatemnila cely stanek
  skupiny.horni.traverse((o) => (o.castShadow = false));

  // ---------- postavy: chuze, rozhovor a prohlizeni stanku v cyklu (vypinatelne) ----------
  // Souradnice ve scenari jsou z Blenderu [x, y, z] v metrech; zBlenderu je prevede.
  const T = (p) => zBlenderu([p[0], p[1], p[2] ?? 0]);
  const SCENAR = {
    // chodci po okruhu kolem stanku; na zastavkach se zastavi a prohlizeji si stanek
    OSOBA_07_chodba_vpredu: { typ: "chuze", v: 0.85, trasa: [
      { p: [-1.5, -3.2] },
      { p: [9.5, -3.2], pauza: 4.5, pohled: [5.0, -0.4, 1.5] },
      { p: [9.5, 7.5] },
      { p: [-1.5, 7.5], pauza: 5.5, pohled: [3.0, 6.0, 1.6] }] },
    OSOBA_06_chodba_vpravo: { typ: "chuze", v: 0.6, trasa: [
      { p: [7.4, 1.5], pauza: 6, pohled: [5.8, 2.0, 1.4] },
      { p: [7.4, 4.0] },
      { p: [8.2, 4.0], pauza: 4, pohled: [5.8, 4.5, 1.6] },
      { p: [8.2, 1.5] }] },
    // pari u LED mluvi spolu a gestikuluje (strida se v mluveni)
    OSOBA_03_u_LED_ukazuje: { typ: "mluvi", partner: "OSOBA_04_u_LED_diva_se", poradi: 0 },
    OSOBA_04_u_LED_diva_se: { typ: "mluvi", partner: "OSOBA_03_u_LED_ukazuje", poradi: 1 },
    // stoji a prohlizi si vystavene veci
    OSOBA_01_navstevnik_pred_pultem: { typ: "prohlizi", cile: [[3.0, -0.1, 1.15], [2.3, -0.1, 1.7], [3.9, 1.35, 1.5]] },
    OSOBA_02_obsluha_za_pultem: { typ: "prohlizi", obsluha: true, cile: [[3.35, -0.85, 1.65], [2.95, 2.2, 1.6], [2.0, 2.45, 1.6]] },
    OSOBA_05_u_sloupu: { typ: "prohlizi", cile: [[5.0, 1.97, 1.6], [5.9, 0.4, 1.5], [4.2, 0.6, 1.2]] },
  };
  const CASTI = ["trup", "hlava", "paze_L_horni", "paze_L_dolni", "paze_R_horni", "paze_R_dolni",
    "noha_L_horni", "noha_L_dolni", "noha_R_horni", "noha_R_dolni"];
  // smer (x, z) v zobrazeni -> natoceni uzlu; figura se diva svym mistnim smerem -Z
  const natoceni = (dx, dz) => Math.atan2(-dx, -dz);
  const zalom = (a) => Math.atan2(Math.sin(a), Math.cos(a));          // uhel do (-pi, pi]
  const mez = (v, a, b) => Math.min(b, Math.max(a, v));
  const NULA = () => ({ bob: 0, yaw: 0, roll: 0, hy: 0, hp: 0, shLx: 0, shLz: 0, elL: 0, shRx: 0, shRz: 0, elR: 0,
    hipL: 0, kL: 0, hipR: 0, kR: 0 });
  const osoby = [];
  const uzel = (jmeno) => gltf.scene.getObjectByName(jmeno);
  for (const [jmeno, c] of Object.entries(SCENAR)) {
    const u = uzel(jmeno); if (!u) continue;
    u.rotation.order = "YXZ";
    u.rotation.setFromQuaternion(u.quaternion);
    const casti = {};
    for (const n of CASTI) casti[n] = u.getObjectByName(`${jmeno}_${n}`);
    const l = { jmeno, u, c, casti, pozice: u.position.clone(), yaw0: u.rotation.y, stav: NULA(), cil: NULA(),
      faze: Math.random() * 10, krok: 0, seg: 0, d: 0, pauza: 0, pohled: null, g: 0, cilIdx: 0, zmena: 0 };
    if (c.typ === "chuze") {
      const a = T(c.trasa[0].p), b = T(c.trasa[1].p);
      l.pozice = a.clone();
      l.yaw0 = natoceni(b.x - a.x, b.z - a.z);
      l.yaw = l.yaw0;
    } else l.yaw = l.yaw0;
    osoby.push(l);
  }
  const poJmene = Object.fromEntries(osoby.map((l) => [l.jmeno, l]));
  const oci = (l) => l.pozice.clone().add(new THREE.Vector3(0, 1.6, 0));
  // natoceni hlavy (relativne k trupu) a sklon na bod v prostoru
  const pohledNa = (l, bod, yawTrupu) => {
    const d = bod.clone().sub(oci(l));
    const hor = Math.hypot(d.x, d.z);
    return {
      hy: mez(zalom(natoceni(d.x, d.z) - yawTrupu), -1.1, 1.1),
      hp: mez(Math.atan2(d.y, hor), -0.45, 0.5),
    };
  };
  const vychoziPoloha = (l) => {
    l.stav = NULA(); l.cil = NULA(); l.g = 0; l.krok = 0;
    if (l.c.typ === "chuze") { l.seg = 0; l.d = 0; l.pauza = 0; l.pozice = T(l.c.trasa[0].p); l.yaw = l.yaw0; }
    else l.yaw = l.yaw0;
    zapis(l);
  };
  const zapis = (l) => {
    const s = l.stav, u = l.u, k = l.casti;
    u.position.set(l.pozice.x, l.pozice.y + s.bob, l.pozice.z);
    u.rotation.set(0, l.yaw + s.yaw, s.roll, "YXZ");
    k.hlava.rotation.set(s.hp, s.hy, 0, "YXZ");
    k.paze_L_horni.rotation.set(s.shLx, 0, s.shLz);
    k.paze_L_dolni.rotation.set(s.elL, 0, 0);
    k.paze_R_horni.rotation.set(s.shRx, 0, -s.shRz);
    k.paze_R_dolni.rotation.set(s.elR, 0, 0);
    k.noha_L_horni.rotation.set(s.hipL, 0, 0);
    k.noha_L_dolni.rotation.set(-s.kL, 0, 0);
    k.noha_R_horni.rotation.set(s.hipR, 0, 0);
    k.noha_R_dolni.rotation.set(-s.kR, 0, 0);
  };
  // chuze: faze kroku a pohyb koncetin podle rychlosti (g = 0 stoji, 1 jde)
  const chuzeKoncetiny = (l, c, g, t) => {
    const f = l.krok;
    c.hipL = g * 0.40 * Math.sin(f);          c.hipR = g * 0.40 * Math.sin(f + Math.PI);
    c.kL = g * 0.55 * Math.max(0, Math.cos(f)); c.kR = g * 0.55 * Math.max(0, Math.cos(f + Math.PI));
    c.shLx = -g * 0.30 * Math.sin(f);        c.shRx = -g * 0.30 * Math.sin(f + Math.PI);
    c.elL = 0.15 + g * 0.25;                  c.elR = 0.15 + g * 0.25;
    c.shLz = 0.05; c.shRz = 0.05;
    c.bob = g * 0.024 * Math.abs(Math.sin(f)); c.roll = g * 0.025 * Math.sin(f);
  };
  const krokChodce = (l, dt, t) => {
    const tr = l.c.trasa, c = l.cil;
    const A = T(tr[l.seg].p), B = T(tr[(l.seg + 1) % tr.length].p);
    const delka = A.distanceTo(B);
    if (l.pauza > 0) {                                // zastavka: diva se na stanek
      l.pauza -= dt;
      const bod = T(l.pohled);
      const dir = bod.clone().sub(l.pozice);
      const yawCil = natoceni(dir.x, dir.z);
      l.yaw += zalom(yawCil - l.yaw) * Math.min(1, dt * 2.2);
      const h = pohledNa(l, bod, l.yaw);
      c.hy = h.hy + 0.12 * Math.sin(t * 0.7 + l.faze); c.hp = h.hp + 0.04 * Math.sin(t * 1.1 + l.faze);
      chuzeKoncetiny(l, c, 0, t);
      c.shRx = 0.05; c.elR = 0.5 + 0.3 * Math.max(0, Math.sin(t * 0.5 + l.faze)); // obcas ruka k obliceji / ukazuje
      c.bob = 0.004 * Math.sin(t * 2 + l.faze);
      return;
    }
    l.d += l.c.v * dt;
    if (l.d >= delka) {
      l.d -= delka; l.seg = (l.seg + 1) % tr.length;
      const w = tr[l.seg];
      if (w.pauza) { l.pauza = w.pauza; l.pohled = w.pohled; l.d = 0; }
    }
    const A2 = T(tr[l.seg].p), B2 = T(tr[(l.seg + 1) % tr.length].p);
    const k = l.d / Math.max(0.001, A2.distanceTo(B2));
    l.pozice.set(A2.x + (B2.x - A2.x) * k, 0, A2.z + (B2.z - A2.z) * k);
    l.yaw += zalom(natoceni(B2.x - A2.x, B2.z - A2.z) - l.yaw) * Math.min(1, dt * 3);
    l.krok += dt * (l.c.v / 0.72) * Math.PI * 2;
    chuzeKoncetiny(l, c, 1, t);
    c.hy = 0.10 * Math.sin(t * 0.6 + l.faze) + 0.25 * Math.max(0, Math.sin(t * 0.23 + l.faze)); // rozhlizi se po stanku
    c.hp = 0.03 * Math.sin(t * 1.3);
  };
  const krokMluvi = (l, dt, t) => {
    const c = l.cil, p = poJmene[l.c.partner];
    const dir = p.pozice.clone().sub(l.pozice);
    const yawNaPartnera = natoceni(dir.x, dir.z);
    const mluvi = Math.floor((t + 3.5 * l.c.poradi) / 7) % 2 === l.c.poradi;   // kdo prave mluvi
    const g = mluvi ? 1 : 0.15;
    const f = t + l.faze;
    c.yaw = zalom(yawNaPartnera - l.yaw) + 0.05 * Math.sin(t * 0.4 + l.faze);
    c.bob = 0.003 * Math.sin(f * 2);
    c.roll = 0.015 * Math.sin(f * 0.7);
    // pravou rukou gestikuluje vic, levou min; lokty se ohybaji nezavisle
    c.shRx = 0.25 + g * (0.40 * Math.sin(f * 1.7) + 0.12 * Math.sin(f * 3.1));
    c.shRz = 0.10 + g * 0.12 * Math.sin(f * 1.3);
    c.elR = 0.8 + g * (0.40 + 0.30 * Math.sin(f * 2.3));
    c.shLx = 0.18 + g * 0.25 * Math.sin(f * 1.5 + 1.0);
    c.shLz = 0.08 + g * 0.08 * Math.sin(f * 1.1);
    c.elL = 0.7 + g * (0.30 + 0.25 * Math.sin(f * 2.0 + 0.5));
    // vahani nohou (preneseni vahy)
    c.hipL = 0.04 * Math.sin(f * 0.5); c.hipR = -0.04 * Math.sin(f * 0.5);
    c.kL = 0.05 + 0.03 * Math.sin(f * 0.5); c.kR = 0.05 - 0.03 * Math.sin(f * 0.5);
    // hlava: mluvici se diva na partnera, poslouchajici kyva
    const h = pohledNa(l, oci(p), l.yaw + c.yaw);
    c.hy = h.hy * 0.9 + (mluvi ? 0.15 * Math.sin(f * 1.1) : 0.04 * Math.sin(f * 0.8));
    c.hp = h.hp + (mluvi ? 0.06 * Math.sin(f * 2.6) : 0.09 * Math.max(0, Math.sin(f * 2.2)));
  };
  const krokProhlizi = (l, dt, t) => {
    const c = l.cil, cile = l.c.cile;
    l.zmena -= dt;
    if (l.zmena <= 0) { l.cilIdx = (l.cilIdx + 1) % cile.length; l.zmena = 3.5 + Math.random() * 3; }
    const bod = T(cile[l.cilIdx]);
    const dir = bod.clone().sub(l.pozice);
    const yawCil = natoceni(dir.x, dir.z);
    c.yaw = mez(zalom(yawCil - l.yaw0), -0.6, 0.6) * 0.45;          // trup se jen mirne natoci za pohledem
    const f = t + l.faze;
    const h = pohledNa(l, bod, l.yaw0 + c.yaw);
    c.hy = h.hy; c.hp = h.hp;
    c.bob = 0.004 * Math.sin(f * 2);
    c.roll = 0.02 * Math.sin(f * 0.4);
    c.hipL = 0.03 * Math.sin(f * 0.35); c.hipR = -0.03 * Math.sin(f * 0.35);
    c.kL = 0.04; c.kR = 0.04;
    if (l.c.obsluha) {              // obsluha: lehce ukazuje a uklani se k navstevnikum
      c.shRx = 0.45 + 0.30 * Math.max(0, Math.sin(f * 0.6)); c.elR = 0.55 + 0.35 * Math.sin(f * 0.6);
      c.shLx = 0.10; c.elL = 0.45; c.shLz = 0.06; c.shRz = 0.10;
    } else {
      c.shRx = 0.06 + 0.04 * Math.sin(f * 0.5); c.elR = 0.25 + 0.10 * Math.sin(f * 0.7);
      c.shLx = 0.06 + 0.04 * Math.sin(f * 0.5 + 1); c.elL = 0.25 + 0.10 * Math.sin(f * 0.7 + 1);
      c.shLz = 0.05; c.shRz = 0.05;
    }
  };
  const aktualizujOsoby = (dt, t) => {
    for (const l of osoby) {
      if (l.c.typ === "chuze") krokChodce(l, dt, t);
      else if (l.c.typ === "mluvi") krokMluvi(l, dt, t);
      else krokProhlizi(l, dt, t);
      const rychlost = Math.min(1, dt * 7);
      for (const k in l.stav) l.stav[k] += (l.cil[k] - l.stav[k]) * rychlost;
      zapis(l);
    }
  };
  let casOsob = 0, pohybZap = true;
  scene.add(gltf.scene);

  const kamera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.05, 200);
  const ovladani = new OrbitControls(kamera, renderer.domElement);
  ovladani.enableDamping = true;
  ovladani.minDistance = 0.4; ovladani.maxDistance = 30;
  ovladani.maxPolarAngle = Math.PI * 0.495;           // nejde se podivat pod podlahu
  ovladani.zoomToCursor = true;

  // ---------- panel: pohledy a prepinace ----------
  const panel = $("#panel");
  const volby = {};
  for (const [skupina, popis] of [["horni", "Horní konstrukce"], ["postavy", "Postavy"]]) {
    const l = document.createElement("label");
    const c = document.createElement("input");
    c.type = "checkbox"; c.checked = true;
    c.addEventListener("change", () => { skupiny[skupina].visible = c.checked; kresli(); });
    l.append(c, popis);
    volby[skupina] = { c, l };
  }
  let let_ = null;
  const preletni = (pozice, cil, hned) => {
    if (hned) { kamera.position.copy(pozice); ovladani.target.copy(cil); ovladani.update(); }
    else let_ = { t: 0, p0: kamera.position.clone(), c0: ovladani.target.clone(), p1: pozice, c1: cil };
  };
  const viditelnost = (horni, postavy, skryt = []) => {
    volby.horni.c.checked = horni; volby.postavy.c.checked = postavy;
    skupiny.horni.visible = horni; skupiny.postavy.visible = postavy;
    for (const s of ["sloup", "pult"]) skupiny[s].visible = !skryt.includes(s);
  };
  const pohled = (p, tlacitko, hned) => {
    // na vysku (telefon) se odstoupi dal, aby se veslo totez do sirky
    const k = Math.max(1, 1.5 / kamera.aspect) ** 0.8;
    const cil = zBlenderu(p.cil);
    const pozice = zBlenderu(p.kamera).sub(cil).multiplyScalar(k).add(cil);
    viditelnost(p.horni !== false, p.postavy !== false);
    vyber.value = ""; vyber.classList.remove("aktivni"); oznac(null);
    panel.querySelectorAll("button").forEach((b) => b.classList.toggle("aktivni", b === tlacitko));
    preletni(pozice, cil, hned);
  };

  // ---------- plochy: obrysy, stitky a natoceni na vybranou plochu ----------
  gltf.scene.updateMatrixWorld(true);
  const plochy = new Map();
  const znaceni = [];
  for (const p of obsah.plochy) {
    const dily = [];
    gltf.scene.traverse((o) => { if (o.isMesh && o.material.name === "Potisk_" + p.id) dily.push(o); });
    if (!dily.length) continue;
    const box = new THREE.Box3();
    dily.forEach((o) => box.expandByObject(o));
    const smer = zBlenderu(p.smer).normalize();
    const skupina = dily[0].parent.name in skupiny ? dily[0].parent : dily[0];

    // obrys plochy (hrany okraju a zlomu)
    const obrysy = dily.map((o) => {
      const c = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 30), new THREE.LineBasicMaterial({ color: 0xffd400, toneMapped: false }));
      c.position.copy(smer).multiplyScalar(0.006);
      c.visible = false;
      o.add(c);
      return c;
    });

    // stitek s cislem plochy, lezi na plose, takze ho zakryje vse, co je pred ni
    const platno = document.createElement("canvas");
    platno.width = 512; platno.height = 192;
    const g = platno.getContext("2d");
    g.fillStyle = "#ffd400"; g.beginPath(); g.roundRect(4, 4, 504, 184, 36); g.fill();
    g.fillStyle = "#111"; g.textAlign = "center"; g.textBaseline = "middle";
    g.font = `bold ${p.id.length > 6 ? 76 : 112}px -apple-system, "Segoe UI", Arial, sans-serif`;
    g.fillText(p.id, 256, 100);
    const t = new THREE.CanvasTexture(platno);
    t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    const rozmer = box.getSize(new THREE.Vector3());
    const sirkaPlochy = Math.abs(smer.x) > 0.5 ? rozmer.z : rozmer.x;
    const s = THREE.MathUtils.clamp(sirkaPlochy * 0.45, 0.34, p.horni ? 1.0 : 0.55);
    const stitek = new THREE.Mesh(new THREE.PlaneGeometry(s, s * 0.375),
      new THREE.MeshBasicMaterial({ map: t, transparent: true, toneMapped: false }));
    // stitek je dole na plose, aby nezakryval loga a texty uprostred
    const misto = box.getCenter(new THREE.Vector3());
    misto.y = box.min.y + rozmer.y * 0.1;
    stitek.position.copy(p.stitek ? zBlenderu(p.stitek) : misto).addScaledVector(smer, 0.04);
    stitek.lookAt(stitek.position.clone().add(smer));
    stitek.visible = false;
    skupina.attach(stitek);              // skryje se spolu se svou casti stanku
    znaceni.push(stitek);
    plochy.set(p.id, { ...p, box, smer, obrysy, stitek });
  }

  let vybrana = null;
  const volbaZnaceni = document.createElement("input");
  volbaZnaceni.type = "checkbox";
  function oznac(id) {
    vybrana = id;
    for (const [klicPlochy, p] of plochy) {
      const videt = volbaZnaceni.checked || klicPlochy === vybrana;
      p.obrysy.forEach((c) => (c.visible = videt));
      p.stitek.visible = videt;
    }
  }
  volbaZnaceni.addEventListener("change", () => oznac(vybrana));

  const natoc = (p) => {
    const stred = p.box.getCenter(new THREE.Vector3());
    const rozmer = p.box.getSize(new THREE.Vector3());
    const bokem = Math.abs(p.smer.x) > 0.5;
    const sirka = bokem ? rozmer.z : rozmer.x;
    const hloubka = bokem ? rozmer.x : rozmer.z;
    const tg = Math.tan(THREE.MathUtils.degToRad(kamera.fov / 2));
    // rezerva 1,3 = okraje a ovladaci panel dole
    const vzdalenost = Math.max(rozmer.y / 2 / tg, sirka / 2 / (tg * kamera.aspect)) * 1.3 + hloubka / 2;
    const k = p.smer.clone().add(new THREE.Vector3(0, p.shora ?? 0.06, 0)).normalize();
    viditelnost(!!p.horni, false, p.skryt);
    preletni(stred.clone().addScaledVector(k, Math.max(vzdalenost, 1.2)), stred);
    oznac(p.id);
  };

  const vyber = document.createElement("select");
  vyber.setAttribute("aria-label", "Plocha");
  vyber.add(new Option("Vyberte plochu…", ""));
  for (const p of plochy.values()) vyber.add(new Option(`${p.id} – ${p.nazev}`, p.id));
  vyber.addEventListener("change", () => {
    vyber.classList.toggle("aktivni", !!vyber.value);
    if (!vyber.value) return oznac(null);
    panel.querySelectorAll("button").forEach((b) => b.classList.remove("aktivni"));
    natoc(plochy.get(vyber.value));
    vyber.blur();
  });

  obsah.pohledy.forEach((p, i) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = p.nazev;
    b.addEventListener("click", () => pohled(p, b));
    panel.append(b);
    if (i === 0) queueMicrotask(() => pohled(p, b, true));
  });
  const volbaPohybu = document.createElement("input");
  volbaPohybu.type = "checkbox"; volbaPohybu.checked = true;
  volbaPohybu.addEventListener("change", () => {
    pohybZap = volbaPohybu.checked;
    if (!pohybZap) osoby.forEach(vychoziPoloha);     // vypnuto: postavy stoji ve vychozi poloze
    kresli();
  });
  const popisPohybu = document.createElement("label");
  popisPohybu.append(volbaPohybu, "Pohyb postav");
  const popisZnaceni = document.createElement("label");
  popisZnaceni.append(volbaZnaceni, "Označení ploch");
  panel.prepend(vyber);
  panel.append(volby.horni.l, volby.postavy.l, popisPohybu, popisZnaceni);
  ovladani.addEventListener("start", () => (let_ = null));

  document.body.prepend(renderer.domElement);
  panel.style.display = "flex";
  const kresli = () => renderer.render(scene, kamera);
  addEventListener("resize", () => {
    kamera.aspect = innerWidth / innerHeight; kamera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });
  const hodiny = new THREE.Clock();
  renderer.setAnimationLoop(() => {
    const dt = hodiny.getDelta();
    if (pohybZap) { casOsob += Math.min(dt, 0.1); aktualizujOsoby(Math.min(dt, 0.1), casOsob); }
    if (let_) {
      let_.t = Math.min(1, let_.t + dt / 0.9);
      const k = let_.t * let_.t * (3 - 2 * let_.t);
      kamera.position.lerpVectors(let_.p0, let_.p1, k);
      ovladani.target.lerpVectors(let_.c0, let_.c1, k);
      if (let_.t === 1) let_ = null;
    }
    ovladani.update();
    kresli();
  });
  window.__nahled = { scene, kamera, ovladani, renderer, plochy, potisky };
}
