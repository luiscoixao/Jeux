// Analyse d'une partie terminée avec Stockfish (moteur local, aucune donnée envoyée)
import { Chess } from "./chess.js";

const DEEP = 480000;           // analyse approfondie : quatre fois plus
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
async function evaluate(uci, whiteToMove, fen, nodes = NODES){
  let cp = 0, mate = 0, line = [];
  const best = await send(["position " + (fen ? "fen " + fen : "startpos") + (uci.length ? " moves " + uci.join(" ") : ""), "go nodes " + nodes], "bestmove", l => {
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

export const inCheck = fen => new Chess(fen).inCheck();

// Même chose, à partir de la notation du coup
export function tryMoveSan(fen, san){
  const g = new Chess(fen), m = g.move(san);
  return { fen:g.fen(), from:m.from, to:m.to, color:m.color, san:m.san, text:describe(fen, m.san) };
}

// Les n derniers coups joués dans une partie, du plus ancien au plus récent. Simple lecture, sans calcul.
export function lastMoves(pgn, fen, n){
  const g = new Chess();
  try{ g.loadPgn(pgn); }catch(e){ return []; }
  if(g.fen().split(" ")[0] !== fen.split(" ")[0]) return [];      // liste de coups en retard sur la position
  return g.history({ verbose:true }).slice(-n).map(m => ({ from:m.from, to:m.to, color:m.color, text:describe(m.before, m.san) }));
}

// Joue un coup choisi par la personne, sans aucun calcul
export function tryMove(fen, move){
  const g = new Chess(fen), m = g.move({ ...move, promotion:"q" });
  return { fen:g.fen(), from:m.from, to:m.to, color:m.color, san:m.san, text:describe(fen, m.san) };
}

// Un coup en toutes lettres : « la dame prend la tour en h8 »
const NAMES = { p:["le", "pion"], n:["le", "cavalier"], b:["le", "fou"], r:["la", "tour"], q:["la", "dame"], k:["le", "roi"] };
export function describe(fen, san){
  let m;
  const g = new Chess(fen);
  try{ m = g.move(san); }catch(e){ return san; }
  const name = t => NAMES[t].join(" ");
  let text = m.san.startsWith("O-O-O") ? "grand roque" : m.san.startsWith("O-O") ? "petit roque"
    : m.captured ? name(m.piece) + " prend " + name(m.captured) + " en " + m.to
    : name(m.piece) + " va en " + m.to;
  if(m.promotion) text += " et devient une " + NAMES[m.promotion][1];
  return text + (g.isCheckmate() ? ", échec et mat" : g.isCheck() ? ", avec échec" : "");
}

// Le moteur ne traite qu'une demande à la fois
let busy = Promise.resolve();
const alone = job => { const r = busy.then(job); busy = r.catch(() => {}); return r; };

const ONE = { p:"un pion", n:"un cavalier", b:"un fou", r:"une tour", q:"une dame" };
const listed = l => l.length > 1 ? l.slice(0, -1).join(", ") + " et " + l[l.length - 1] : l[0];

// Bilan des prises : ce qui s'annule est retiré
function tally(won, lost){
  won = [...won]; lost = [...lost];
  for(const c of [...won]){ const k = lost.indexOf(c); if(k >= 0){ lost.splice(k, 1); won.splice(won.indexOf(c), 1); } }
  const sum = l => l.reduce((s, c) => s + VALUE[c], 0), v = sum(won) - sum(lost);
  const names = l => listed([..."qrbnp"].filter(c => l.includes(c)).map(c => { const n = l.filter(x => x === c).length; return n === 1 ? ONE[c] : ["deux", "trois", "quatre"][n - 2] + " " + NAMES[c][1] + "s"; }));
  const text = v > 0 ? "Vous gagnez " + names(won) + (lost.length ? " contre " + names(lost) : "") + "."
    : v < 0 ? "Vous perdez " + names(lost) + (won.length ? " contre " + names(won) : "") + "."
    : won.length ? "Vous échangez " + names(lost) + " contre " + names(won) + "." : "";
  return { v, text };
}

// Trois coups d'avance : le meilleur coup de chaque camp, recalculé à chaque fois. san : premier coup imposé, sinon le meilleur
// sans : les coups de la partie, ou une position (FEN) avec ply = 0
export const ahead = (sans, ply, me, san) => alone(async () => {
  const start = typeof sans === "string" ? sans : null, g = start ? new Chess(start) : new Chess(), steps = [], won = [], lost = [];
  if(start && g.isAttacked(g.findPiece({ type:"k", color:g.turn() === "w" ? "b" : "w" })[0], g.turn())) throw new Error("position impossible");
  for(let i = 0; i < ply; i++) g.move(sans[i]);
  const uci = g.history({ verbose:true }).map(h => h.from + h.to + (h.promotion || ""));
  let promoted = false, r = null;
  await openEngine();
  for(let i = 0; ; i++){
    let m = i ? null : san;
    if(!m){
      if(g.isGameOver()) break;
      r = await evaluate(uci, g.turn() === "w", start);
      m = { from:r.best.slice(0, 2), to:r.best.slice(2, 4), promotion:r.best[4] };
      // Après 3 coups chacun, seulement pour finir un échange en cours
      if(i >= 6 && (i >= 12 || r.mate || !steps[i - 1].take || !new Chess(g.fen()).move(m).captured)) break;
    }
    const before = g.fen(), d = g.move(m);
    uci.push(d.from + d.to + (d.promotion || ""));
    if(d.captured) (d.color === me ? won : lost).push(d.captured);
    if(d.promotion) promoted = true;
    steps.push({ fen:g.fen(), from:d.from, to:d.to, mine:d.color === me, take:!!d.captured, text:describe(before, d.san) });
  }
  if(g.isCheckmate()) return { steps, text:g.turn() === me ? "Vous êtes mat." : "Vous gagnez la partie." };
  if(g.isGameOver()) return { steps, text:"La partie est nulle." };
  if(r.mate) return { steps, text:(r.mate > 0) === (g.turn() === me) ? "Le mat est forcé pour vous." : "Vous ne pouvez plus éviter le mat." };
  const w = winPct(r.cp), win = me === "w" ? w : 100 - w;
  const state = win >= 80 ? "Vous êtes nettement mieux." : win >= 60 ? "Vous êtes un peu mieux." : win > 40 ? "La position est équilibrée."
    : win > 20 ? "Votre adversaire est un peu mieux." : "Votre adversaire est nettement mieux.";
  return { steps, text:[promoted ? "" : tally(won, lost).text, state].filter(Boolean).join(" ") };
});

// Ce qui se passe après un coup : les coups suivants, jusqu'à ce que les prises s'arrêtent, et le bilan
export const follow = (sans, ply, san) => alone(async () => {
  const g = new Chess(), steps = [], won = [], lost = [];
  for(let i = 0; i < ply; i++) g.move(sans[i]);
  const me = g.turn(), uci = g.history({ verbose:true }).map(h => h.from + h.to + (h.promotion || ""));
  const push = m => {
    const before = g.fen(), d = g.move(m);
    if(d.captured) (d.color === me ? won : lost).push(d.captured);
    if(d.promotion && d.color !== me) lost.push("p");
    steps.push({ fen:g.fen(), from:d.from, to:d.to, mine:d.color === me, text:describe(before, d.san) });
    return d;
  };
  const first = push(san);
  uci.push(first.from + first.to + (first.promotion || ""));
  let win = 100, mate = 0, sure = true;
  if(!g.isGameOver()){
    await openEngine();
    const r = await evaluate(uci, g.turn() === "w"), w = winPct(r.cp);
    win = me === "w" ? w : 100 - w;
    mate = -r.mate;                       // 1 : je donne mat ; -1 : je le subis
    const probe = new Chess(g.fen()), line = [];
    for(const u of r.line.slice(0, 14)){
      try{ line.push(probe.move({ from:u.slice(0, 2), to:u.slice(2, 4), promotion:u[4] })); }catch(e){ break; }
    }
    const full = mate && line.length <= 5 && probe.isCheckmate();
    for(let i = 0; i < line.length; i++){
      if(i === line.length - 1 && line[i].captured && !full) sure = false;   // échange dont on ne voit pas la fin
      // Au-delà de 5 coups, seulement pour finir un échange en cours
      if(!full && (i < 5 ? !line.slice(i, i + 3).some(m => m.captured) : !(line[i].captured && line[i - 1].captured))) break;
      push(line[i].san);
    }
  }else if(g.isDraw()) win = 50;
  const { v, text:gain } = tally(won, lost);
  let text = "";
  if(g.isCheckmate()) text = g.turn() === me ? "Vous êtes mat." : "Vous gagnez la partie.";
  else if(mate) text = mate > 0 ? "Le mat est forcé." : "Vous allez vous faire mater.";
  else text = gain;
  return { steps, win, v, text, sure, mated:g.isCheckmate() && g.turn() === me };
});

// Les prises tentantes : une pièce plus forte que ce que rapporte le bon coup
export function tempting(sans, ply, best, v){
  const g = new Chess();
  for(let i = 0; i < ply; i++) g.move(sans[i]);
  return g.moves({ verbose:true }).filter(m => m.captured && m.san !== best && VALUE[m.captured] >= 3 && VALUE[m.captured] > Math.max(v, 0))
    .sort((x, y) => VALUE[y.captured] - VALUE[x.captured] || VALUE[x.piece] - VALUE[y.piece]).slice(0, 2).map(m => m.san);
}

// Libère le moteur quand il a fini sa tâche en cours
export const releaseEngine = () => alone(async () => closeEngine());

export const sanOf = (sans, ply, move) => {
  const g = new Chess();
  for(let i = 0; i < ply; i++) g.move(sans[i]);
  return g.move({ ...move, promotion:"q" }).san;
};

export const analyse = (sans, onProgress, stopped) => alone(() => examine(sans, onProgress, stopped, NODES, job => job()));

// En arrière-plan : le moteur est rendu après chaque position, pour ne pas bloquer les exercices
export const analyseDeep = (sans, onProgress, stopped) => examine(sans, onProgress, stopped, DEEP, alone);

async function examine(sans, onProgress, stopped, nodes, turn){
  const game = new Chess(), uci = [], evals = [], bests = [], mates = [], lines = [];
  await turn(async () => { await openEngine(); await send(["ucinewgame", "isready"], "readyok"); });
  for(let i = 0; i <= sans.length; i++){
    if(stopped()) return null;
    bests.push(null);
    lines.push([]);
    mates.push(0);          // 1 : le camp au trait a un mat forcé ; -1 : il le subit
    if(game.isCheckmate()){ evals.push(game.turn() === "w" ? -1000 : 1000); mates[i] = -1; }
    else if(game.isStalemate() || game.isInsufficientMaterial()) evals.push(0);
    else{
      const r = await turn(async () => { await openEngine(); return evaluate(uci, game.turn() === "w", null, nodes); });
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

/* ---------- Leçon à tirer d'une erreur ---------- */
const the = t => NAMES[t].join(" "), e = t => NAMES[t][0] === "la" ? "e" : "";
const isMate = (g, san) => { g.move(san); const x = g.isCheckmate(); g.undo(); return x; };
const mateIn1 = g => g.moves().find(m => m.endsWith("#") && isMate(g, m));
const cap = s => s[0].toUpperCase() + s.slice(1);

// La plus grosse prise gagnante du camp au trait
function bestCapture(fen){
  return new Chess(fen).moves({ verbose:true }).filter(m => m.captured).map(m => ({ m, v:gain(fen, m.san) })).sort((x, y) => y.v - x.v)[0];
}

// Rend une consigne et une raison compréhensibles, ou null si l'erreur ne s'explique pas simplement
export function lesson(sans, ply, best, cause){
  const g = new Chess();
  for(let i = 0; i < ply; i++) g.move(sans[i]);
  const fen = g.fen(), me = g.turn();
  const after = new Chess(fen), played = after.move(sans[ply]), fenAfter = after.fen();
  const good = new Chess(fen), b = good.move(best);
  const wrong = reply => ({ fen:fenAfter, reply });

  // 1. Mat en 1 ou 2 coups
  if(good.isCheckmate()) return { kind:"mate", ask:"Mat en 1 coup", why:cap(describe(fen, best)) + ".", error:null };
  if(cause === "mate"){
    const replies = good.moves();
    if(replies.length && replies.every(r => { good.move(r); const m = mateIn1(good); good.undo(); return m; }))
      return { kind:"mate", ask:"Mat en 2 coups : trouvez le premier", why:cap(describe(fen, best)) + ", puis mat au coup suivant.", error:null };
  }
  // 2. Le coup joué permet un mat immédiat
  const mate = mateIn1(after);
  if(mate) return { kind:"threat", choice:true, ask:"L'un de ces coups permet un mat. Que jouez-vous ?", why:"Ce coup évite le mat.", error:{ ...wrong(mate), text:cap(describe(fenAfter, mate)) + "." } };
  // 3. Une pièce adverse est à prendre
  if(b.captured && gain(fen, best) >= 1){
    const free = !good.moves({ verbose:true }).some(x => x.to === b.to);
    return { kind:"take", ask:b.captured === "p" ? "Un pion est à prendre" : "Une pièce est à prendre",
      why:free ? "Personne ne peut vous reprendre." : "Vous gagnez " + the(b.captured) + ", plus fort" + e(b.captured) + " que " + the(b.piece) + ".",
      error:{ fen:fenAfter, reply:null, text:"Vous avez laissé passer " + the(b.captured) + " en " + b.to + "." } };
  }
  // 4. Une de vos pièces est perdue
  if(cause === "hang"){
    const c = bestCapture(fenAfter);
    if(c && c.v >= 2){
      const { m } = c, moved = m.to === played.to;
      const threatened = !moved && new Chess(fen).attackers(m.to, me === "w" ? "b" : "w").includes(m.from);
      const text = "Après votre coup, " + the(m.piece) + " prend " + the(m.captured) + " en " + m.to + ".";
      if(threatened) return { kind:"save", ask:"Une de vos pièces est menacée", why:cap(the(m.captured)) + " en " + m.to + " était attaqué" + e(m.captured) + " par " + the(m.piece) + " en " + m.from + "." + (b.from === m.to ? " Vous l'avez mis" + e(m.captured) + " à l'abri." : good.attackers(m.to, me).length ? (e(m.captured) ? " Elle" : " Il") + " est maintenant défendu" + e(m.captured) + "." : ""), error:{ ...wrong(m.san), text } };
      return { kind:"safe", choice:true, ask:"L'un de ces coups perd une pièce. Que jouez-vous ?", why:"Avec ce coup, vous ne perdez rien.", error:{ ...wrong(m.san), text } };
    }
  }
  // 5. Fourchette
  if(cause === "fork"){
    const f = after.moves().find(s => isFork(fenAfter, s));
    if(f) return { kind:"fork", choice:true, ask:"L'un de ces coups permet une fourchette. Que jouez-vous ?", why:"Ce coup évite la fourchette.", error:{ ...wrong(f), text:cap(describe(fenAfter, f)) + " et attaque deux pièces." } };
  }
  return null;
}

// Le moteur confirme-t-il ce que la leçon affirme ?
export function proven(l, best, played){
  if(!best.sure || best.win - played.win < 10 || l.kind !== "take" && !played.sure) return false;
  if(l.kind === "take") return best.v >= 1 && (!played.sure || best.v > played.v);
  if(l.kind === "threat") return played.mated && best.win >= 5;
  if(l.kind === "mate") return best.win > 95;
  return best.v >= 0 && (played.v <= -2 || played.mated);
}

// La position vient-elle d'une de ces parties en cours ? games : [{ fen, pgn }]
export function inProgress(fen, games){
  const cells = f => f.split(" ")[0].replace(/\d/g, n => ".".repeat(n)).replace(/\//g, "");
  const here = cells(fen), gap = f => [...cells(f)].filter((c, i) => c !== here[i]).length;
  return games.some(g => {
    if(gap(g.fen) <= 4) return true;          // même position, à un ou deux coups près
    const c = new Chess();
    try{ c.loadPgn(g.pgn); }catch(e){ return false; }
    return c.history().length > 6 && c.history({ verbose:true }).slice(6).some(m => cells(m.after) === here);
  });
}

// Revanche : reprendre une position d'une partie terminée contre le moteur, bridé au niveau d'un joueur de club débutant.
const SKILL = 3;
function replay(start, sans){
  const g = new Chess(start);
  sans.forEach(s => g.move(s));
  return { g, uci:g.history({ verbose:true }).map(h => h.from + h.to + (h.promotion || "")) };
}
const sanFrom = (g, uci) => new Chess(g.fen()).move({ from:uci.slice(0, 2), to:uci.slice(2, 4), promotion:uci[4] }).san;

// Où en est la partie ? win : chances de gain de me (0 à 100) ; best : meilleur coup du camp qui doit jouer
export const assess = (start, sans, me) => alone(async () => {
  const { g, uci } = replay(start, sans), fen = g.fen();
  if(g.isCheckmate()) return { fen, over:g.turn() === me ? "loss" : "win", win:g.turn() === me ? 0 : 100 };
  if(g.isGameOver()) return { fen, over:"draw", win:50 };
  await openEngine();
  const r = await evaluate(uci, g.turn() === "w", start), w = winPct(r.cp);
  return { fen, over:null, win:me === "w" ? w : 100 - w, best:sanFrom(g, r.best) };
});

export const opponent = (start, sans) => alone(async () => {
  const { g, uci } = replay(start, sans);
  await openEngine();
  await send(["setoption name Skill Level value " + SKILL, "isready"], "readyok");
  try{ return sanFrom(g, (await evaluate(uci, g.turn() === "w", start, 20000)).best); }
  finally{ if(worker) await send(["setoption name Skill Level value 20", "isready"], "readyok"); }
});
