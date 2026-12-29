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
  let cp = 0, mate = 0, line = [];
  const best = await send(["position startpos" + (uci.length ? " moves " + uci.join(" ") : ""), "go nodes " + NODES], "bestmove", l => {
    const m = l.match(/ score (cp|mate) (-?\d+)(?! (?:upper|lower)bound)/);
    if(m){
      mate = m[1] === "mate" ? Math.sign(m[2]) : 0;
      cp = mate ? 1000 * mate : +m[2];
      const pv = l.match(/ pv (.+)$/);
      if(pv) line = pv[1].split(" ");
    }
  });
  cp = Math.max(-1000, Math.min(1000, cp));
  return { cp: whiteToMove ? cp : -cp, mate, line, best: best.split(" ")[1] };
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

// Coups permis dans une position : [{ from, to }]
export const legalMoves = fen => new Chess(fen).moves({ verbose:true }).map(m => ({ from:m.from, to:m.to }));

// Un coup en toutes lettres : « la dame prend la tour en h8 »
const NAMES = { p:["le", "pion"], n:["le", "cavalier"], b:["le", "fou"], r:["la", "tour"], q:["la", "dame"], k:["le", "roi"] };
export function describe(fen, san){
  let m;
  const g = new Chess(fen);
  try{ m = g.move(san); }catch(e){ return san; }
  const name = t => NAMES[t].join(" ");
  let text = m.san.startsWith("O-O-O") ? "grand roque" : m.san.startsWith("O-O") ? "petit roque"
    : m.captured ? name(m.piece) + " de " + m.from + " prend " + name(m.captured) + " en " + m.to
    : name(m.piece) + " va de " + m.from + " en " + m.to;
  if(m.promotion) text += " et devient une " + NAMES[m.promotion][1];
  return text + (g.isCheckmate() ? ", échec et mat" : g.isCheck() ? ", avec échec" : "");
}

// Ce coup vaut-il (presque) le meilleur ? Évite de refuser un autre bon coup
export async function asGood(sans, ply, move, best){
  await openEngine();
  const score = async m => {
    const g = new Chess();
    for(let i = 0; i < ply; i++) g.move(sans[i]);
    const white = g.turn() === "w", uci = g.history({ verbose:true }).map(h => h.from + h.to + (h.promotion || ""));
    const d = g.move(m);
    uci.push(d.from + d.to + (d.promotion || ""));
    if(g.isCheckmate()) return 100;
    if(g.isDraw()) return 50;
    const w = winPct((await evaluate(uci, !white)).cp);
    return white ? w : 100 - w;
  };
  return await score(best) - await score({ ...move, promotion:"q" }) < 5;
}

export async function analyse(sans, onProgress, stopped){
  const game = new Chess(), uci = [], evals = [], bests = [], mates = [], lines = [];
  await openEngine();
  await send(["ucinewgame", "isready"], "readyok");
  for(let i = 0; i <= sans.length; i++){
    if(stopped()) return null;
    bests.push(null);
    lines.push([]);
    mates.push(0);          // 1 : le camp au trait a un mat forcé ; -1 : il le subit
    if(game.isCheckmate()){ evals.push(game.turn() === "w" ? -1000 : 1000); mates[i] = -1; }
    else if(game.isStalemate() || game.isInsufficientMaterial()) evals.push(0);
    else{
      const r = await evaluate(uci, game.turn() === "w");
      evals.push(r.cp);
      const m = r.best.match(/^(..)(..)(.?)$/);
      mates[i] = r.mate;
      lines[i] = r.line;
      if(m) bests[i] = (new Chess(game.fen()).move({ from:m[1], to:m[2], promotion:m[3] || undefined }).san);
    }
    if(i < sans.length){
      const mv = game.move(sans[i]);
      uci.push(mv.from + mv.to + (mv.promotion || ""));
    }
    onProgress(i / sans.length);
  }
  return { ...score(evals, sans, bests), faults:findFaults(sans, evals.map(winPct), bests, mates, lines) };
}

/* ---------- Nature des erreurs ---------- */
const VALUE = { p:1, n:3, b:3, r:5, q:9, k:0 };

// Gain de matériel d'un coup : pièce prise, moins la sienne si la case est défendue
function gain(fen, san){
  const g = new Chess(fen), m = g.move(san);
  if(!m.captured) return 0;
  const recapture = g.moves({ verbose:true }).some(x => x.to === m.to);
  return VALUE[m.captured] - (recapture ? VALUE[m.piece] : 0);
}

// Le coup attaque deux pièces de valeur à la fois, sans pouvoir être pris
function isFork(fen, san){
  const g = new Chess(fen), m = g.move(san), foe = g.turn();
  if(g.moves({ verbose:true }).some(x => x.to === m.to)) return false;
  let n = 0;
  for(const row of g.board()) for(const p of row)
    if(p && p.color === foe && (p.type === "k" || VALUE[p.type] > VALUE[m.piece]
      || (VALUE[p.type] >= 3 && !g.isAttacked(p.square, foe))) && g.attackers(p.square, m.color).includes(m.to)) n++;
  return n >= 2;
}

// Matériel gagné ou perdu par le camp color en suivant la ligne du moteur jusqu'à une position calme
function swing(fen, line, color){
  const g = new Chess(fen);
  let sum = 0;
  for(let i = 0; i < line.length; i++){
    const [, from, to, promotion] = line[i].match(/^(..)(..)(.?)$/);
    if(i >= 4 && !g.get(to)) break;      // au-delà de 4 demi-coups, on ne suit que les prises
    let m;
    try{ m = g.move({ from, to, promotion:promotion || undefined }); }catch(e){ break; }
    const v = (m.captured ? VALUE[m.captured] : 0) + (m.promotion ? VALUE[m.promotion] - 1 : 0);
    sum += m.color === color ? v : -v;
  }
  return sum;
}

// Une erreur coûte au moins 10 points de chances de gain. Une seule cause par erreur, la plus parlante.
function findFaults(sans, wins, bests, mates, lines){
  const game = new Chess(), list = [];
  sans.forEach((san, i) => {
    const fen = game.fen(), sign = i % 2 ? -1 : 1, loss = sign * (wins[i] - wins[i + 1]);
    const m = game.move(san), after = game.fen(), best = bests[i], reply = bests[i + 1];
    if(loss < 10 || !best || best.replace(/[+#]/g, "") === san) return;
    const kept = m.captured ? VALUE[m.captured] : 0;
    const pieces = fen.split(" ")[0].replace(/[^nbrqNBRQ]/g, "").length;
    const why = mates[i] === 1 ? "mate"
      : mates[i + 1] === 1 ? "king"
      : reply && gain(after, reply) - kept >= 2 ? "hang"
      : gain(fen, best) >= 1 && gain(fen, best) > gain(fen, san) ? "gift"
      : reply && isFork(after, reply) ? "fork"
      : kept + swing(after, lines[i + 1] || [], m.color) <= -2 || swing(fen, lines[i], m.color) - kept - swing(after, lines[i + 1] || [], m.color) >= 2 ? "tactic"
      : i < 20 ? "opening" : pieces <= 6 ? "endgame" : "plan";
    list.push({ ply:i, best, loss:Math.round(loss), why, piece:m.piece });
  });
  return list;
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
