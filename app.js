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

  // ---------- postavy: chuze po okruhu a rozhovor v cyklu (vypinatelne) ----------
  // souradnice v cesta jsou z Blenderu [x, y] (y do hloubky); v zobrazeni se prevedou na zBlenderu
  const CHODCI = {
    OSOBA_07_chodba_vpredu: { cesta: [[-1.5, -3.2], [9.5, -3.2], [9.5, 7.5], [-1.5, 7.5]], rychlost: 0.8 },
    OSOBA_06_chodba_vpravo: { cesta: [[7.4, 1.5], [7.4, 4.0], [8.2, 4.0], [8.2, 1.5]], rychlost: 0.6 },
  };
  const DVOJICE = [["OSOBA_03_u_LED_ukazuje", "OSOBA_04_u_LED_diva_se"]];   // stoji proti sobe a mluvi
  const STOJI = ["OSOBA_01_navstevnik_pred_pultem", "OSOBA_02_obsluha_za_pultem", "OSOBA_05_u_sloupu"];
  const uzel = (jmeno) => gltf.scene.getObjectByName(jmeno);
  // smer (x, z) ve scene -> natoceni uzlu; figura kouka svym mistnim smerem -Z (Blender +Y)
  const natoceni = (dx, dz) => Math.atan2(-dx, -dz);
  const osoby = [];
  for (const [jmeno, c] of Object.entries(CHODCI)) {
    const u = uzel(jmeno); if (!u) continue;
    const body = c.cesta.map(([x, y]) => zBlenderu([x, y, 0]));
    const useky = body.map((p, i) => p.distanceTo(body[(i + 1) % body.length]));
    const L = useky.reduce((a, b) => a + b, 0);
    const a0 = body[0], a1 = body[1];
    u.position.copy(a0);
    const z = { pos: a0.clone(), yaw: natoceni(a1.x - a0.x, a1.z - a0.z) };
    osoby.push({ u, typ: "chuze", body, useky, L, v: c.rychlost, z });
  }
  for (const [a, b] of DVOJICE) {
    const ua = uzel(a), ub = uzel(b); if (!ua || !ub) continue;
    const d = ub.position.clone().sub(ua.position); d.y = 0;
    osoby.push({ u: ua, typ: "mluvi", yaw: natoceni(d.x, d.z), z: { pos: ua.position.clone(), yaw: natoceni(d.x, d.z) }, faze: 0 });
    osoby.push({ u: ub, typ: "mluvi", yaw: natoceni(-d.x, -d.z), z: { pos: ub.position.clone(), yaw: natoceni(-d.x, -d.z) }, faze: 1.3 });
  }
  STOJI.forEach((jmeno, i) => {
    const u = uzel(jmeno); if (!u) return;
    u.rotation.order = "YXZ";
    u.rotation.setFromQuaternion(u.quaternion);
    const z = { pos: u.position.clone(), yaw: u.rotation.y };
    osoby.push({ u, typ: "stoji", z, faze: i * 2.1 });
  });
  const vychoziPoloha = (o) => { o.u.position.copy(o.z.pos); o.u.rotation.set(0, o.z.yaw, 0, "YXZ"); };
  const aktualizujOsoby = (t) => {
    for (const o of osoby) {
      const u = o.u;
      if (o.typ === "chuze") {
        const kroku = t * o.v / 0.7;                       // kroky za sekundu
        let s = (t * o.v) % o.L, i = 0;
        while (s > o.useky[i] && i < o.useky.length - 1) { s -= o.useky[i]; i++; }
        const a = o.body[i], b = o.body[(i + 1) % o.body.length];
        const k = s / o.useky[i];
        const f = kroku * Math.PI;
        u.position.set(a.x + (b.x - a.x) * k, 0.02 * Math.abs(Math.sin(f)), a.z + (b.z - a.z) * k);
        u.rotation.set(0, natoceni(b.x - a.x, b.z - a.z), 0.03 * Math.sin(f), "YXZ");
      } else if (o.typ === "mluvi") {
        const f = t + o.faze;
        u.position.set(o.z.pos.x, o.z.pos.y + 0.006 * Math.abs(Math.sin(f * 4.5)), o.z.pos.z);
        u.rotation.set(0.02 * Math.sin(f * 2.1), o.yaw + 0.1 * Math.sin(f * 0.9), 0.015 * Math.sin(f * 1.7), "YXZ");
      } else {
        const f = t * 0.3 + o.faze;
        u.position.set(o.z.pos.x, o.z.pos.y + 0.003 * Math.sin(t * 2.2 + o.faze), o.z.pos.z);
        u.rotation.set(0, o.z.yaw + 0.05 * Math.sin(f), 0, "YXZ");
      }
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
    if (pohybZap) { casOsob += dt; aktualizujOsoby(casOsob); }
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
  window.__nahled = { scene, kamera, renderer, plochy, potisky };
}
