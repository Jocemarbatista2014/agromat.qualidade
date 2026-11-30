"use strict";
/* Leitura da ordem de carregamento por OCR (gratuita, sem chave): tesseract.js + regras de texto. */
const path = require("path");
const fs = require("fs");

let workerP = null;
function getWorker(cacheDir) {
  if (!workerP) {
    workerP = (async () => {
      const { createWorker } = require("tesseract.js");
      fs.mkdirSync(cacheDir, { recursive: true });
      return createWorker("por", 1, { cachePath: cacheDir, logger: () => {} });
    })().catch((e) => { workerP = null; throw e; });
  }
  return workerP;
}

async function prep(buf) {
  try {
    const sharp = require("sharp");
    const meta = await sharp(buf).metadata();
    const k = meta.width && meta.width < 2400 ? 2400 / meta.width : 1;
    let img = sharp(buf).rotate().flatten({ background: "#ffffff" }).grayscale();
    if (k > 1) img = img.resize({ width: Math.round(meta.width * k), kernel: "lanczos3" });
    return await img.normalize().sharpen().png().toBuffer();
  } catch (e) { return buf; }
}
async function ocrImages(buffers, cacheDir, psm) {
  const w = await getWorker(cacheDir);
  await w.setParameters({ tessedit_pageseg_mode: String(psm || 6), preserve_interword_spaces: "1" });
  const out = [];
  for (const b of buffers) { const r = await w.recognize(await prep(b)); out.push(r.data.text || ""); }
  return out.join("\n");
}

const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
const PLACA = /\b([A-Z]{3})\s*[-.]?\s*(\d[A-Z0-9]\d{2})\b/g;

const L2D = { O: "0", Q: "0", D: "0", I: "1", L: "1", Z: "2", S: "5", B: "8", G: "6", T: "7" };
const D2L = { 0: "O", 1: "I", 2: "Z", 5: "S", 8: "B", 6: "G", 7: "T", 4: "A" };
/* corrige confusões comuns do OCR conforme a posição: LLL N (L ou N) NN */
function fixPlate(tok) {
  if (tok.length !== 7) return null;
  let out = "";
  for (let i = 0; i < 7; i++) {
    const ch = tok[i];
    if (i < 3) { if (/[A-Z]/.test(ch)) out += ch; else if (D2L[ch]) out += D2L[ch]; else return null; }
    else if (i === 4) { out += /[A-Z0-9]/.test(ch) ? ch : ""; if (out.length !== 5) return null; }
    else { if (/\d/.test(ch)) out += ch; else if (L2D[ch]) out += L2D[ch]; else return null; }
  }
  return out;
}
function plates(text) {
  const t = norm(text).replace(/[|]/g, "I");
  const found = []; let m;
  PLACA.lastIndex = 0;
  while ((m = PLACA.exec(t))) {
    const p = m[1] + m[2];
    if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(p)) continue;
    const ex = found.find((x) => x.p === p);
    const ctx = t.slice(Math.max(0, m.index - 40), m.index);
    const lab = /(CAVALO|TRATOR)/.test(ctx), trailer = /(CARRETA|DOLLY|REBOQUE)/.test(ctx.slice(-25));
    if (ex) { ex.n++; ex.lab = ex.lab || lab; ex.trailer = ex.trailer && trailer; } else found.push({ p, i: m.index, n: 1, lab, trailer });
  }
  /* placa do cavalo logo após o rótulo: tolera caractere sobrando (ex.: MJIT-6F60) e letras/números trocados */
  const lr = /(CAVALO|TRATOR)\s*[:.\-]?\s*([A-Z0-9]{3,4})[\s.\-]{0,2}([A-Z0-9]{4})(?![A-Z0-9])/g;
  while ((m = lr.exec(t))) {
    const tok = m[2] + m[3];
    const cands = [];
    if (tok.length === 7) cands.push(tok);
    if (tok.length === 8) {
      /* o caractere sobrando costuma ser um traço lido como I, L ou 1 */
      const ks = [0, 1, 2, 3, 4, 5, 6, 7].sort((x, y) => (/[IL1|]/.test(tok[y]) ? 1 : 0) - (/[IL1|]/.test(tok[x]) ? 1 : 0));
      for (const k of ks) cands.push(tok.slice(0, k) + tok.slice(k + 1));
    }
    for (const c of cands) {
      const p = fixPlate(c);
      if (!p) continue;
      const ex = found.find((x) => x.p === p);
      if (ex) { ex.n = (ex.n || 1) + 1; ex.lab = true; }
      else found.push({ p, i: m.index, n: 1, lab: true, aprox: true });
      break;
    }
  }
  if (!found.length) {
    /* tentativa tolerante: sequências de 7 caracteres (com hífen/espaço) perto da palavra PLACA */
    const rx = /([A-Z0-9]{3})[\s.\-]{0,2}([A-Z0-9]{4})/g;
    while ((m = rx.exec(t))) {
      const ctx = t.slice(Math.max(0, m.index - 40), m.index);
      if (!/(PLACA|CAVALO|TRATOR|VEICULO|CARRETA)/.test(ctx)) continue;
      const p = fixPlate(m[1] + m[2]);
      if (p && !found.some((x) => x.p === p)) found.push({ p, i: m.index, aprox: true });
    }
  }
  return found;
}

function labeled(lines, rx) {
  for (let i = 0; i < lines.length; i++) {
    const m = rx.exec(norm(lines[i]));
    if (m) {
      let v = lines[i].slice(m.index + m[0].length).replace(/^[\s:.\-–]+/, "").trim();
      if (!v && lines[i + 1]) v = lines[i + 1].trim();
      if (v) return v.replace(/\s{2,}.*$/, "").trim();
    }
  }
  return null;
}

function parseNumberBR(s) {
  const t = String(s).replace(/[^\d.,]/g, "");
  if (!t) return null;
  if (t.indexOf(",") >= 0) return Number(t.replace(/\./g, "").replace(",", "."));
  if (/^\d{1,3}(\.\d{3})+$/.test(t)) return Number(t.replace(/\./g, ""));
  return Number(t);
}

function parseOrdem(text) {
  const avisos = ["Leitura por OCR gratuito: confira todos os campos antes de salvar."];
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const T = norm(text);

  let placa = null;
  const ps = plates(text);
  if (ps.length) {
    const cav = ps.filter((x) => x.lab);
    const nonTrailer = ps.filter((x) => !x.trailer);
    const pool = cav.length ? cav : (nonTrailer.length ? nonTrailer : ps);
    const win = pool.slice().sort((a, b) => (cav.length ? (b.n || 1) - (a.n || 1) : 0) || a.i - b.i)[0];
    placa = win.p;
    if (win.aprox) avisos.push("Placa lida com correção automática de letras/números: confira.");
    if (pool.length > 1 && pool[0] && pool.filter((x) => (x.n || 1) === (win.n || 1)).length > 1) avisos.push("Placa com leituras diferentes (" + pool.map((x) => x.p).join(" / ") + "): confira a letra.");
    const others = ps.filter((x) => !pool.includes(x)).map((x) => x.p);
    if (others.length) avisos.push("Outras placas no documento: " + others.join(", ") + ".");
  } else avisos.push("Placa não encontrada.");

  let pesoKg = null, pesoTipo = null;
  const qi = T.search(/QUANTIDADE\s*(KG)?/);
  if (qi >= 0) {
    const nums = T.slice(qi, qi + 260).match(/\d{1,3}(?:\.\d{3})+|\d{4,6}/g) || [];
    for (const x of nums) { const n = parseNumberBR(x); if (n >= 1000 && n <= 80000) { pesoKg = Math.round(n); pesoTipo = "quantidade kg"; break; } }
  }
  const wr = /(CAPACIDADE|PESO\s+LIQUIDO|PESO\s+BRUTO|PESO\s+DA\s+CARGA|PESO|QUANTIDADE|VOLUME|TARA)[^\d\n]{0,25}([\d.,]+)\s*(KG|QUILOS?|TON(?:ELADAS?)?|T\b)?/g;
  let m, best = null;
  while (pesoKg == null && (m = wr.exec(T))) {
    let n = parseNumberBR(m[2]); if (!(n > 0)) continue;
    const un = m[3] || "";
    if (/^T/.test(un)) n *= 1000;
    else if (!un && n < 100) n *= 1000; // "37" ou "37,5" sem unidade → toneladas
    if (n < 1000 || n > 80000) continue;
    if (/TARA/.test(m[1])) continue;
    best = { n: Math.round(n), tipo: m[1].toLowerCase().replace(/\s+/g, " ") }; break;
  }
  if (best) { pesoKg = best.n; pesoTipo = best.tipo; }
  if (pesoKg == null) avisos.push("Peso não encontrado.");

  let produto = null;
  const pick = (x) => /\bFARELO\b/.test(x) ? "Farelo" : /\bOLEO\b/.test(x) ? "Óleo" : /\bMILHO\b/.test(x) ? "Milho" : /\bSOJA\b/.test(x) ? "Soja" : null;
  const pm = /PRODUTO\s*[:.\-]?\s*([^\n]{0,60})/.exec(T);
  produto = (pm && pick(pm[1])) || pick(T);
  if (!produto) avisos.push("Produto não identificado.");

  const clean = (v) => (v ? v.replace(/[_|]+/g, " ").replace(/\s{2,}/g, " ").trim() : null);
  const transportadora = clean(labeled(lines, /\b(TRANSPORTADORA|TRANSPORTADOR|EMPRESA TRANSPORTADORA)\b/));
  const motoristaRaw = clean(labeled(lines, /\b(MOTORISTA|CONDUTOR)\b/));
  const motorista = motoristaRaw ? (motoristaRaw.replace(/\s*\d[\d.\-\/\s]*(CPF.*)?$/i, "").replace(/\s*CPF.*$/i, "").trim() || null) : null;
  const origem = clean(labeled(lines, /\b(ORIGEM|PROCEDENCIA|LOCAL (DE )?CARREGAMENTO|REMETENTE)\b/));
  const destino = clean(labeled(lines, /\b(DESTINO|DESTINATARIO|LOCAL (DE )?DESCARGA)\b/));
  let numeroOrdem = null;
  const nm = /(ORDEM\s+DE\s+CARREGAMENTO|\bOC\b|\bORDEM)\s*(?:N[O°º.]*|NUMERO)?\s*[:.\-]?\s*(\d[\d./-]{2,})/.exec(T);
  if (nm) numeroOrdem = nm[2].replace(/[./-]+$/, "");
  if (!transportadora) avisos.push("Transportadora não encontrada.");
  if (!motorista) avisos.push("Motorista não encontrado.");
  return { placa, pesoKg, pesoTipo, transportadora, motorista, produto, origem, destino, numeroOrdem, avisos };
}

async function lerOrdem(buffers, cacheDir) {
  const t6 = await ocrImages(buffers, cacheDir, 6);
  if (!t6.trim()) throw Object.assign(new Error("sem texto"), { code: "no_text" });
  /* duas leituras (blocos de texto e página inteira): as placas lidas nas duas "votam" */
  const t3 = await ocrImages(buffers, cacheDir, 3);
  const res = parseOrdem(t6 + "\n" + t3);
  if (!res.placa) console.error("ocr: placa não encontrada. Texto lido (início):", JSON.stringify(t6.slice(0, 700)));
  return res;
}
module.exports = { lerOrdem, parseOrdem };
