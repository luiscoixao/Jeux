// Analyse d'une partie terminée avec Stockfish (moteur local, aucune donnée envoyée)
import { Chess } from "./chess.js";

const NODES = 120000;          // effort par position : même résultat sur tous les appareils
let worker = null, listener = null, ready = null;

function send(cmd, until, onLine){
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { closeEngine(); reject(new Error("moteur muet")); }, 60000);
    listener = { line(l){ if(onLine) onLine(l); if(l.startsWith(until)){ clearTimeout(timer); listener = null; resolve(l); } },
                 stop(e){ clearTimeout(timer); listener = null; reject(e); } };
    cmd.forEach(c => worker.postMessage(c));
  });
}

function openEngine(){
  if(ready) return ready;
  worker = new Worker(new URL("./stockfish-19-lite-single.js", import.meta.url));
  worker.onmessage = e => { if(listener && typeof e.data === "string") listener.line(e.data); };
  worker.onerror = () => { const l = listener; closeEngine(); if(l) l.stop(new Error("moteur indisponible")); };
  ready = send(["uci"], "uciok").then(() => send(["setoption name Hash value 16", "isready"], "readyok"));
  ready.catch(() => { ready = null; });
  return ready;
}

export function closeEngine(){
  if(worker) worker.terminate();
  worker = null; ready = null;
}

// Évaluation en centipions du point de vue des Blancs, bornée à ±1000
async function evaluate(uci, whiteToMove){
  let cp = 0;
  const best = await send(["position startpos" + (uci.length ? " moves " + uci.join(" ") : ""), "go nodes " + NODES], "bestmove", l => {
    const m = l.match(/ score (cp|mate) (-?\d+)(?! (?:upper|lower)bound)/);
    if(m) cp = m[1] === "cp" ? +m[2] : (+m[2] > 0 ? 1000 : -1000);
  });
  cp = Math.max(-1000, Math.min(1000, cp));
  return { cp: whiteToMove ? cp : -cp, best: best.split(" ")[1] };
}

// Formules de précision inspirées de celles de Lichess
const winPct = cp => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
const moveAccuracy = loss => Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669 + 1));

function deviation(a){
  const m = a.reduce((s, x) => s + x, 0) / a.length;
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
}

// Précision d'un joueur. wins : chances de gain (0 à 100) de ce joueur, avant et après chaque coup ;
// first : 0 s'il a les Blancs, 1 s'il a les Noirs.
// Dans la moyenne harmonique, un coup compte au moins 10 : une seule grosse gaffe n'écrase pas toute la partie.
export function accuracy(wins, first){
  const n = wins.length - 1, size = Math.max(2, Math.min(8, Math.floor(n / 10)));
  let sum = 0, weights = 0, inverse = 0, k = 0;
  for(let i = first; i < n; i += 2){
    const acc = moveAccuracy(Math.max(0, wins[i] - wins[i + 1]));
    const from = Math.max(0, Math.min(i + 2 - size, n + 1 - size));
    const w = Math.max(.5, Math.min(12, deviation(wins.slice(from, from + size))));
    sum += acc * w; weights += w; inverse += 1 / Math.max(acc, 10); k++;
  }
  return k ? Math.round((sum / weights + k / inverse) * 5) / 10 : null;
}

export function score(evals, sans, bests){
  const wins = evals.map(winPct), n = sans.length;
  const make = () => ({ n:0, best:0, exc:0, good:0, inac:0, err:0, miss:0, blun:0 });
  const side = { white:make(), black:make() };
  let key = null, before = 0;   // before : perte du coup précédent (celui de l'autre joueur)
  for(let i = 0; i < n; i++){
    const white = i % 2 === 0, s = side[white ? "white" : "black"], sign = white ? 1 : -1;
    const loss = Math.max(0, sign * (wins[i] - wins[i + 1]));
    s.n++;
    if(sans[i] === (bests[i] || "").replace(/[+#]/g, "")) s.best++;
    else if(loss >= 10 && before >= 10) s.miss++;   // l'autre venait de se tromper, occasion non saisie
    else if(loss >= 15) s.blun++;
    else if(loss >= 10) s.err++;
    else if(loss >= 5) s.inac++;
    else if(loss >= 2) s.good++;
    else s.exc++;
    before = loss;
    if(loss >= 10 && (!key || loss > key.loss))
      key = { loss, move: Math.floor(i / 2) + 1 + (white ? ". " : "... ") + sans[i], color: white ? "white" : "black", best: bests[i] };
  }
  const rounded = wins.map(Math.round), flipped = rounded.map(x => 100 - x);
  return { key, wins:rounded,
    white: side.white.n ? { ...side.white, acc:accuracy(rounded, 0) } : null,
    black: side.black.n ? { ...side.black, acc:accuracy(flipped, 1) } : null };
}

// Position avant le demi-coup ply (0 = départ), avec les cases du coup joué et du meilleur coup
export function positionAt(sans, ply, best){
  const game = new Chess();
  for(let i = 0; i < ply; i++) game.move(sans[i]);
  const fen = game.fen();
  const squares = san => { try{ const m = san && new Chess(fen).move(san); return m ? { from:m.from, to:m.to } : null; }catch(e){ return null; } };
  return { fen, played:squares(sans[ply]), best:squares(best) };
}

export async function analyse(sans, onProgress, stopped){
  const game = new Chess(), uci = [], evals = [], bests = [];
  await openEngine();
  await send(["ucinewgame", "isready"], "readyok");
  for(let i = 0; i <= sans.length; i++){
    if(stopped()) return null;
    if(game.isCheckmate()) evals.push(game.turn() === "w" ? -1000 : 1000);
    else if(game.isStalemate() || game.isInsufficientMaterial()) evals.push(0);
    else{
      const r = await evaluate(uci, game.turn() === "w");
      evals.push(r.cp);
      const m = r.best.match(/^(..)(..)(.?)$/);
      if(m && i < sans.length) bests.push(new Chess(game.fen()).move({ from:m[1], to:m[2], promotion:m[3] || undefined }).san);
    }
    if(i < sans.length){
      const mv = game.move(sans[i]);
      uci.push(mv.from + mv.to + (mv.promotion || ""));
    }
    onProgress(i / sans.length);
  }
  return score(evals, sans, bests);
}

// Niveau d'après les résultats : Elo pour lequel le score attendu égale le score obtenu.
// Une victoire et une défaite fictives contre un adversaire moyen évitent un résultat infini.
export function levelFromResults(games){
  const mean = games.reduce((s, g) => s + g.opp, 0) / games.length;
  const opps = [...games.map(g => g.opp), mean, mean];
  const got = games.reduce((s, g) => s + g.score, 0) + 1;
  const p = (r, o) => 1 / (1 + 10 ** ((o - r) / 400));
  let lo = 0, hi = 4000;
  for(let i = 0; i < 40; i++){
    const mid = (lo + hi) / 2;
    if(opps.reduce((s, o) => s + p(mid, o), 0) < got) lo = mid; else hi = mid;
  }
  const info = opps.reduce((s, o) => s + p(lo, o) * (1 - p(lo, o)), 0);
  return { elo: lo, margin: 173.7 / Math.sqrt(info) };
}
