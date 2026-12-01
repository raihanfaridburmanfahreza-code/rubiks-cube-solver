import {
  SLICE_N, TWIST_N, PERM_N, SLICE_PERM_N, SLICE_GOAL, PHASE2_MOVES,
} from './tables.ts';
import type { Tables } from './tables.ts';

// Clean, readable WebAssembly bytecode emitter (zero opaque binary/base64 blobs).
const OP = {
  BLOCK: 0x02,
  LOOP: 0x03,
  IF: 0x04,
  ELSE: 0x05,
  END: 0x0b,
  BR: 0x0c,
  BR_IF: 0x0d,
  RETURN: 0x0f,
  CALL: 0x10,
  LOCAL_GET: 0x20,
  LOCAL_SET: 0x21,
  LOCAL_TEE: 0x22,
  GLOBAL_GET: 0x23,
  GLOBAL_SET: 0x24,
  I32_LOAD: 0x28,
  I32_LOAD8_S: 0x2c,
  I32_LOAD8_U: 0x2d,
  I32_LOAD16_U: 0x2f,
  I32_STORE: 0x36,
  I32_STORE8: 0x3a,
  I32_CONST: 0x41,
  I32_EQZ: 0x45,
  I32_EQ: 0x46,
  I32_NE: 0x47,
  I32_LT_S: 0x48,
  I32_GT_S: 0x4a,
  I32_LE_S: 0x4c,
  I32_GE_S: 0x4e,
  I32_ADD: 0x6a,
  I32_SUB: 0x6b,
  I32_MUL: 0x6c,
  I32_DIV_U: 0x6e,
  I32_REM_U: 0x70,
  I32_AND: 0x71,
  I32_OR: 0x72,
  I32_XOR: 0x73,
  I32_SHL: 0x74,
  I32_SHR_U: 0x76,
};

const VAL_I32 = 0x7f;
const VOID = 0x40;
const BFS_Q_CAP = 2000000; // 2M entries (8 MB) — fits prun3 d=7 (776K) & cornerPdb d=8 (~1.69M)
const LE4_TABLE_LEN = 16384; // power of 2 > 6,379 / 0.75
const CORNER_PDB_CAP = 10; // exact 0..9, 10 = >=10
const CORNER_PDB_CHECK_MAX = 8; // prune when goal - at - 1 <= 8 (69%..99.6% prune rate)

function pushUleb(out: number[], v: number): void {
  let x = v >>> 0;
  do {
    let b = x & 0x7f;
    x >>>= 7;
    if (x !== 0) b |= 0x80;
    out.push(b);
  } while (x !== 0);
}

function pushSleb(out: number[], v: number): void {
  let x = v | 0;
  for (;;) {
    let b = x & 0x7f;
    x >>= 7;
    const done = (x === 0 && (b & 0x40) === 0) || (x === -1 && (b & 0x40) !== 0);
    if (!done) b |= 0x80;
    out.push(b);
    if (done) break;
  }
}

function pushStr(out: number[], s: string): void {
  pushUleb(out, s.length);
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
}

function makeSection(id: number, body: number[]): number[] {
  const out: number[] = [id];
  pushUleb(out, body.length);
  for (let i = 0; i < body.length; i++) out.push(body[i]);
  return out;
}

class CodeEmitter {
  b: number[] = [];
  op(c: number): this { this.b.push(c); return this; }
  i32(v: number): this { this.b.push(OP.I32_CONST); pushSleb(this.b, v | 0); return this; }
  lget(i: number): this { this.b.push(OP.LOCAL_GET); pushUleb(this.b, i); return this; }
  lset(i: number): this { this.b.push(OP.LOCAL_SET); pushUleb(this.b, i); return this; }
  ltee(i: number): this { this.b.push(OP.LOCAL_TEE); pushUleb(this.b, i); return this; }
  gget(i: number): this { this.b.push(OP.GLOBAL_GET); pushUleb(this.b, i); return this; }
  gset(i: number): this { this.b.push(OP.GLOBAL_SET); pushUleb(this.b, i); return this; }
  call(i: number): this { this.b.push(OP.CALL); pushUleb(this.b, i); return this; }
  block(t = VOID): this { this.b.push(OP.BLOCK, t); return this; }
  loop(t = VOID): this { this.b.push(OP.LOOP, t); return this; }
  if_(t = VOID): this { this.b.push(OP.IF, t); return this; }
  else_(): this { this.b.push(OP.ELSE); return this; }
  end(): this { this.b.push(OP.END); return this; }
  br(d: number): this { this.b.push(OP.BR); pushUleb(this.b, d); return this; }
  brIf(d: number): this { this.b.push(OP.BR_IF); pushUleb(this.b, d); return this; }
  load8u(off: number): this { this.b.push(OP.I32_LOAD8_U, 0); pushUleb(this.b, off); return this; }
  load8s(off: number): this { this.b.push(OP.I32_LOAD8_S, 0); pushUleb(this.b, off); return this; }
  load16u(off: number): this { this.b.push(OP.I32_LOAD16_U, 1); pushUleb(this.b, off); return this; }
  load32(off: number): this { this.b.push(OP.I32_LOAD, 2); pushUleb(this.b, off); return this; }
  store8(off: number): this { this.b.push(OP.I32_STORE8, 0); pushUleb(this.b, off); return this; }
  store32(off: number): this { this.b.push(OP.I32_STORE, 2); pushUleb(this.b, off); return this; }
}

function encodeFuncBody(numI32Locals: number, code: CodeEmitter): number[] {
  const body: number[] = [];
  if (numI32Locals > 0) {
    pushUleb(body, 1);
    pushUleb(body, numI32Locals);
    body.push(VAL_I32);
  } else {
    pushUleb(body, 0);
  }
  for (let i = 0; i < code.b.length; i++) body.push(code.b[i]);
  body.push(OP.END);
  const out: number[] = [];
  pushUleb(out, body.length);
  for (let i = 0; i < body.length; i++) out.push(body[i]);
  return out;
}

interface Layout {
  totalBytes: number;
  recPath: number;
  allowedAll: number;
  allowedNonG1: number;
  moveFace: number;
  flipMove: number;
  twistMove: number;
  sliceMove: number;
  pruneTwistSlice: number;
  rawFsPacked: number;
  twistConj: number;
  fsSymMove: number;
  fsSelfSym: number;
  prun3: number;
  prun3Bytes: number;
  prun3Le4: number;
  prun3Le4Mask: number;
  twistSymToRep: number;
  twistClassOf: number;
  flipBySym: number;
  pruneTwistFlip: number;
  cpMoveAll: number;
  ssMoveAll: number;
  pruneCpSp: number;
  twist16ToSym: number;
  twist16SelfSym: number;
  twist16SymMove: number;
  cpConj: number;
  cornerPdb: number;
  cornerPdbBytes: number;
  bfsQ0: number;
  bfsQ1: number;
  leList: number;
  prun3Cap: number;
  fsClassCount: number;
  twist16ClassCount: number;
}

function align8(n: number): number { return (n + 7) & ~7; }

function computeLayout(t: Tables): Layout {
  let off = 0;
  const alloc = (bytes: number): number => {
    const start = align8(off);
    off = start + bytes;
    return start;
  };
  const prun3States = t.fsClassCount * TWIST_N;
  const prun3Bytes = (prun3States + 3) >>> 2; // 2-bit packed (35.2 MB for fast L3 cache)
  const cornerPdbBytes = t.twist16ClassCount * PERM_N; // 6.77 MB 8-bit corner PDB
  const recPath = alloc(32);
  const allowedAll = alloc(49 * 20);
  const allowedNonG1 = alloc(49 * 10);
  const moveFace = alloc(24);
  const flipMove = alloc(t.flipMove.byteLength);
  const twistMove = alloc(t.twistMove.byteLength);
  const sliceMove = alloc(t.sliceMove.byteLength);
  const pruneTwistSlice = alloc(t.pruneTwistSlice.byteLength);
  const rawFsPacked = alloc(t.rawFsToSym.byteLength);
  const twistConj = alloc(t.twistConj.byteLength);
  const fsSymMove = alloc(t.fsSymMove.byteLength);
  const fsSelfSym = alloc(t.fsSelfSym.byteLength);
  const prun3 = alloc(prun3Bytes + 8);
  const prun3Le4 = alloc(LE4_TABLE_LEN * 4);
  const twistSymToRep = alloc(t.twistSymToRep.byteLength);
  const twistClassOf = alloc(t.twistClassOf.byteLength);
  const flipBySym = alloc(t.flipBySym.byteLength);
  const pruneTwistFlip = alloc(t.pruneTwistFlip.byteLength);
  const cpMoveAll = alloc(t.cpMoveAll.byteLength);
  const ssMoveAll = alloc(t.ssMoveAll.byteLength);
  const pruneCpSp = alloc(t.pruneCpSp.byteLength);
  const twist16ToSym = alloc(t.twist16ToSym.byteLength);
  const twist16SelfSym = alloc(t.twist16SelfSym.byteLength);
  const twist16SymMove = alloc(t.twist16SymMove.byteLength);
  const cpConj = alloc(t.cpConj.byteLength);
  const cornerPdb = alloc(cornerPdbBytes + 8);
  const bfsQ0 = alloc(BFS_Q_CAP * 4);
  const bfsQ1 = alloc(BFS_Q_CAP * 4);
  const leList = alloc(LE4_TABLE_LEN * 4);
  return {
    totalBytes: align8(off),
    recPath, allowedAll, allowedNonG1, moveFace,
    flipMove, twistMove, sliceMove,
    pruneTwistSlice, rawFsPacked,
    twistConj, fsSymMove, fsSelfSym,
    prun3, prun3Bytes, prun3Le4, prun3Le4Mask: LE4_TABLE_LEN - 1,
    twistSymToRep, twistClassOf, flipBySym, pruneTwistFlip,
    cpMoveAll, ssMoveAll, pruneCpSp,
    twist16ToSym, twist16SelfSym, twist16SymMove, cpConj,
    cornerPdb, cornerPdbBytes,
    bfsQ0, bfsQ1, leList,
    prun3Cap: t.prun3Cap,
    fsClassCount: t.fsClassCount,
    twist16ClassCount: t.twist16ClassCount,
  };
}

function buildWasmBytes(L: Layout): Uint8Array {
  const G_USED = 0;
  const G_CAP = 1;
  const G_ABORT = 2;
  const G_CP0 = 3;
  const G_SS0 = 4;

  // 0: import env.onLeaf(at, cp, sp) -> i32
  // 1: probeLe4(idx) -> i32
  // 2: checkLeaf(at, goal, cp) -> i32
  // 3: enumRec(depth, flip, twist, slice, cp, prevFace, prevPrevFace, at, goal) -> i32
  // 4: setState(used, cap, aborted, cp0, ss0) -> void
  // 5: getUsed() -> i32
  // 6: getAborted() -> i32
  // 7: buildPrun3(startClass, hCap) -> i32 (returns leCount)
  // 8: buildCornerPdb(hCap) -> i32 (returns visited count < hCap)
  const FN_ONLEAF = 0;
  const FN_PROBE_LE4 = 1;
  const FN_CHECKLEAF = 2;
  const FN_ENUMREC = 3;
  const FN_SETSTATE = 4;
  const FN_GETUSED = 5;
  const FN_GETABORT = 6;
  const FN_BUILD_PRUN3 = 7;
  const FN_BUILD_CORNER = 8;

  const types: [number[], number[]][] = [
    [[VAL_I32, VAL_I32, VAL_I32], [VAL_I32]], // 0: onLeaf, checkLeaf
    [[VAL_I32], [VAL_I32]],                   // 1: probeLe4, buildCornerPdb
    [[VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]], // 2: enumRec
    [[VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], []], // 3: setState
    [[], [VAL_I32]],                          // 4: getUsed, getAborted
    [[VAL_I32, VAL_I32], [VAL_I32]],          // 5: buildPrun3
  ];

  // --- Fn 1: probeLe4(idx=0) -> i32 ---
  // locals: 1=slot, 2=e
  const fnProbe = new CodeEmitter();
  fnProbe
    .lget(0).i32(2654435761 | 0).op(OP.I32_MUL).i32(L.prun3Le4Mask).op(OP.I32_AND).lset(1)
    .loop()
      .lget(1).i32(2).op(OP.I32_SHL).load32(L.prun3Le4).ltee(2)
      .i32(-1).op(OP.I32_EQ).if_()
        .i32(L.prun3Cap - 3).op(OP.RETURN)
      .end()
      .lget(2).i32(3).op(OP.I32_SHR_U).lget(0).op(OP.I32_EQ).if_()
        .lget(2).i32(7).op(OP.I32_AND).op(OP.RETURN)
      .end()
      .lget(1).i32(1).op(OP.I32_ADD).i32(L.prun3Le4Mask).op(OP.I32_AND).lset(1)
      .br(0)
    .end()
    .i32(L.prun3Cap - 3);

  // --- Fn 2: checkLeaf(at=0, goal=1, cp=2) -> i32 ---
  // locals: 3=ss, 4=j, 5=m, 6=sp, 7=maxDepth2
  const fnCheckLeaf = new CodeEmitter();
  fnCheckLeaf
    .lget(1).lget(0).op(OP.I32_SUB).lset(7)
    .gget(G_SS0).lset(3)
    .i32(0).lset(4)
    .block()
      .loop()
        .lget(4).lget(0).op(OP.I32_GE_S).brIf(1)
        .lget(4).load8s(L.recPath).lset(5)
        .lget(3).i32(18).op(OP.I32_MUL).lget(5).op(OP.I32_ADD).i32(1).op(OP.I32_SHL)
        .load16u(L.ssMoveAll).lset(3)
        .lget(4).i32(1).op(OP.I32_ADD).lset(4)
        .br(0)
      .end()
    .end()
    .lget(3).i32(SLICE_PERM_N).op(OP.I32_REM_U).lset(6)
    .lget(2).i32(SLICE_PERM_N).op(OP.I32_MUL).lget(6).op(OP.I32_ADD).load8u(L.pruneCpSp)
    .lget(7).op(OP.I32_LE_S).if_()
      .lget(0).lget(2).lget(6).call(FN_ONLEAF)
      .if_()
        .i32(0).op(OP.RETURN)
      .end()
    .end()
    .i32(1);

  // --- Fn 3: enumRec(depth=0, flip=1, twist=2, slice=3, cp=4, prevFace=5, prevPrevFace=6, at=7, goal=8) -> i32 ---
  // locals:
  //   9=ptr, 10=endPtr, 11=m, 12=nf, 13=nt, 14=ns, 15=rem1,
  //   16=fBase, 17=tBase, 18=sBase, 19=packed, 20=idx3, 21=v,
  //   22=cpBase, 23=remTotal, 24=ncp, 25=twPack
  const fnEnum = new CodeEmitter();
  fnEnum
    .gget(G_ABORT).if_().i32(0).op(OP.RETURN).end()
    .gget(G_USED).i32(1).op(OP.I32_ADD).ltee(11).gset(G_USED)
    .lget(11).gget(G_CAP).op(OP.I32_GT_S).if_()
      .i32(1).gset(G_ABORT).i32(0).op(OP.RETURN)
    .end()
    .lget(0).op(OP.I32_EQZ).if_()
      .lget(1).op(OP.I32_EQZ).if_()
        .lget(2).op(OP.I32_EQZ).if_()
          .lget(3).i32(SLICE_GOAL).op(OP.I32_EQ).if_()
            .lget(7).lget(8).lget(4).call(FN_CHECKLEAF).op(OP.RETURN)
          .end()
        .end()
      .end()
      .i32(1).op(OP.RETURN)
    .end()
    .lget(1).i32(18).op(OP.I32_MUL).lset(16)
    .lget(2).i32(18).op(OP.I32_MUL).lset(17)
    .lget(3).i32(18).op(OP.I32_MUL).lset(18)
    .lget(4).i32(18).op(OP.I32_MUL).lset(22)
    .lget(5).i32(1).op(OP.I32_ADD).i32(7).op(OP.I32_MUL)
    .lget(6).i32(1).op(OP.I32_ADD).op(OP.I32_ADD).lset(9)
    // depth === 1
    .lget(0).i32(1).op(OP.I32_EQ).if_()
      .lget(9).i32(10).op(OP.I32_MUL).ltee(9)
      .load8u(L.allowedNonG1).lget(9).op(OP.I32_ADD).lset(10)
      .lget(9).i32(1).op(OP.I32_ADD).lset(9)
      .block()
        .loop()
          .lget(9).lget(10).op(OP.I32_GT_S).brIf(1)
          .block()
            .lget(9).load8u(L.allowedNonG1).lset(11)
            .lget(18).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.sliceMove)
            .i32(SLICE_GOAL).op(OP.I32_NE).brIf(0)
            .lget(16).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.flipMove)
            .brIf(0)
            .lget(17).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.twistMove)
            .brIf(0)
            .gget(G_USED).i32(1).op(OP.I32_ADD).ltee(12).gset(G_USED)
            .lget(12).gget(G_CAP).op(OP.I32_GT_S).if_()
              .i32(1).gset(G_ABORT).i32(0).op(OP.RETURN)
            .end()
            .lget(7).lget(11).store8(L.recPath)
            .lget(22).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.cpMoveAll).lset(24)
            .lget(7).i32(1).op(OP.I32_ADD).lget(8).lget(24).call(FN_CHECKLEAF)
            .op(OP.I32_EQZ).if_().i32(0).op(OP.RETURN).end()
          .end()
          .lget(9).i32(1).op(OP.I32_ADD).lset(9)
          .br(0)
        .end()
      .end()
      .i32(1).op(OP.RETURN)
    .end()
    // depth >= 2
    .lget(0).i32(1).op(OP.I32_SUB).lset(15) // rem1
    .lget(8).lget(7).op(OP.I32_SUB).i32(1).op(OP.I32_SUB).lset(23) // remTotal = goal - at - 1
    .lget(9).i32(20).op(OP.I32_MUL).ltee(9)
    .load8u(L.allowedAll).lget(9).op(OP.I32_ADD).lset(10)
    .lget(9).i32(1).op(OP.I32_ADD).lset(9)
    .block()
      .loop()
        .lget(9).lget(10).op(OP.I32_GT_S).brIf(1)
        .block()
          .lget(9).load8u(L.allowedAll).lset(11)
          .lget(16).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.flipMove).lset(12)
          .lget(18).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.sliceMove).lset(14)
          .lget(12).i32(SLICE_N).op(OP.I32_MUL).lget(14).op(OP.I32_ADD).i32(2).op(OP.I32_SHL)
          .load32(L.rawFsPacked).ltee(19)
          .i32(20).op(OP.I32_SHR_U).lget(15).op(OP.I32_GT_S).brIf(0)
          .lget(17).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.twistMove).lset(13)
          .lget(13).i32(SLICE_N).op(OP.I32_MUL).lget(14).op(OP.I32_ADD).load8u(L.pruneTwistSlice)
          .lget(15).op(OP.I32_GT_S).brIf(0)
          // 2-bit prun3 (35.2 MB) when rem1 < prun3Cap
          .lget(15).i32(L.prun3Cap).op(OP.I32_LT_S).if_()
            .lget(19).i32(4).op(OP.I32_SHR_U).i32(0xffff).op(OP.I32_AND).i32(TWIST_N).op(OP.I32_MUL)
            .lget(13).i32(4).op(OP.I32_SHL).lget(19).i32(15).op(OP.I32_AND).op(OP.I32_ADD)
            .i32(1).op(OP.I32_SHL).load16u(L.twistConj).op(OP.I32_ADD).ltee(20)
            .i32(2).op(OP.I32_SHR_U).load8u(L.prun3)
            .lget(20).i32(3).op(OP.I32_AND).i32(1).op(OP.I32_SHL)
            .op(OP.I32_SHR_U).i32(3).op(OP.I32_AND).ltee(21)
            .if_()
              .lget(21).i32(L.prun3Cap - 3).op(OP.I32_ADD).lget(15).op(OP.I32_GT_S).brIf(2)
            .else_()
              .lget(15).i32(L.prun3Cap - 3).op(OP.I32_LT_S).if_()
                .lget(20).call(FN_PROBE_LE4).lget(15).op(OP.I32_GT_S).brIf(3)
              .end()
            .end()
          .else_()
            .lget(13).i32(1).op(OP.I32_SHL).load16u(L.twistClassOf).i32(11).op(OP.I32_SHL)
            .lget(12).i32(3).op(OP.I32_SHL).lget(13).load8u(L.twistSymToRep).op(OP.I32_ADD)
            .i32(1).op(OP.I32_SHL).load16u(L.flipBySym).op(OP.I32_ADD)
            .load8u(L.pruneTwistFlip).lget(15).op(OP.I32_GT_S).brIf(1)
          .end()
          // Update cp only for children surviving Phase-1 pruning
          .lget(22).lget(11).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.cpMoveAll).lset(24)
          // E2: 16-symmetry cornerPDB pruning when remTotal <= 9
          .lget(23).i32(CORNER_PDB_CHECK_MAX).op(OP.I32_LE_S).if_()
            .lget(13).i32(1).op(OP.I32_SHL).load16u(L.twist16ToSym).ltee(25)
            .i32(4).op(OP.I32_SHR_U).i32(PERM_N).op(OP.I32_MUL)
            .lget(24).i32(4).op(OP.I32_SHL).lget(25).i32(15).op(OP.I32_AND).op(OP.I32_OR)
            .i32(1).op(OP.I32_SHL).load16u(L.cpConj).op(OP.I32_ADD)
            .load8u(L.cornerPdb).lget(23).op(OP.I32_GT_S).brIf(1)
          .end()
          .lget(7).lget(11).store8(L.recPath)
          .lget(15).lget(12).lget(13).lget(14).lget(24)
          .lget(11).load8u(L.moveFace).lget(5)
          .lget(7).i32(1).op(OP.I32_ADD).lget(8)
          .call(FN_ENUMREC)
          .op(OP.I32_EQZ).if_().i32(0).op(OP.RETURN).end()
        .end()
        .lget(9).i32(1).op(OP.I32_ADD).lset(9)
        .br(0)
      .end()
    .end()
    .i32(1);

  const fnSetState = new CodeEmitter();
  fnSetState
    .lget(0).gset(G_USED)
    .lget(1).gset(G_CAP)
    .lget(2).gset(G_ABORT)
    .lget(3).gset(G_CP0)
    .lget(4).gset(G_SS0);

  const fnGetUsed = new CodeEmitter();
  fnGetUsed.gget(G_USED);

  const fnGetAbort = new CodeEmitter();
  fnGetAbort.gget(G_ABORT);

  // Helper: emit 2-bit set in L.prun3 at idxLocal to codeLocal, using tmpLocal for shift
  const emitSet2Bit = (fn: CodeEmitter, idxLocal: number, codeLocal: number, tmpLocal: number): void => {
    fn.lget(idxLocal).i32(2).op(OP.I32_SHR_U)
      .lget(idxLocal).i32(2).op(OP.I32_SHR_U).load8u(L.prun3)
      .i32(3).lget(idxLocal).i32(3).op(OP.I32_AND).i32(1).op(OP.I32_SHL).ltee(tmpLocal)
      .op(OP.I32_SHL).i32(-1).op(OP.I32_XOR).op(OP.I32_AND)
      .lget(codeLocal).lget(tmpLocal).op(OP.I32_SHL).op(OP.I32_OR)
      .store8(L.prun3);
  };

  // --- Fn 7: buildPrun3(startClass=0, hCap=1) -> i32 (returns leCount) ---
  // Queue BFS for d = 0 .. hCap-2 (fills 2-bit prun3 + leList for d <= hCap-4)
  // locals:
  //   2=d, 3=nd, 4=code, 5=record, 6=last, 7=qSrc, 8=qDst, 9=qn, 10=qnNext,
  //   11=i, 12=cur, 13=cl, 14=tw, 15=fsRow, 16=twRow, 17=m, 18=packed,
  //   19=ncl, 20=ntw, 21=nidx, 22=ss, 23=s, 24=sidx, 25=leCount, 26=tmpSh, 27=nclBase
  const fnBuildPrun3 = new CodeEmitter();
  fnBuildPrun3
    .i32(L.bfsQ0).lset(7)
    .i32(L.bfsQ1).lset(8)
    .lget(0).i32(TWIST_N).op(OP.I32_MUL).lset(21) // startIdx
    .i32(0).lset(4); // code = 0
  emitSet2Bit(fnBuildPrun3, 21, 4, 26);
  fnBuildPrun3
    // leList[0] = (startIdx << 3) | 0; leCount = 1
    .i32(0).lget(21).i32(3).op(OP.I32_SHL).store32(L.leList)
    .i32(1).lset(25)
    // qSrc[0] = startIdx; qn = 1
    .lget(7).lget(21).store32(0)
    .i32(1).lset(9)
    .i32(0).lset(2) // d = 0
    .block()
      .loop()
        .lget(2).lget(1).i32(2).op(OP.I32_SUB).op(OP.I32_GT_S).brIf(1) // d > hCap - 2
        .lget(2).lget(1).i32(2).op(OP.I32_SUB).op(OP.I32_EQ).lset(6)   // last
        .lget(2).i32(1).op(OP.I32_ADD).ltee(3)                         // nd = d + 1
        .lget(1).i32(3).op(OP.I32_SUB).op(OP.I32_LE_S).if_()
          .i32(0).lset(4)
        .else_()
          .lget(3).lget(1).i32(3).op(OP.I32_SUB).op(OP.I32_SUB).lset(4)
        .end()
        .lget(3).lget(1).i32(4).op(OP.I32_SUB).op(OP.I32_LE_S).lset(5) // record = nd <= hCap - 4
        .i32(0).lset(10) // qnNext = 0
        .i32(0).lset(11) // i = 0
        .block()
          .loop()
            .lget(11).lget(9).op(OP.I32_GE_S).brIf(1)
            .lget(11).i32(2).op(OP.I32_SHL).lget(7).op(OP.I32_ADD).load32(0).ltee(12)
            .i32(TWIST_N).op(OP.I32_DIV_U).ltee(13)
            .i32(TWIST_N).op(OP.I32_MUL).lset(14)
            .lget(12).lget(14).op(OP.I32_SUB).lset(14) // tw = cur - cl * TWIST_N
            .lget(13).i32(18).op(OP.I32_MUL).lset(15)  // fsRow
            .lget(14).i32(18).op(OP.I32_MUL).lset(16)  // twRow
            .i32(0).lset(17) // m = 0
            .block()
              .loop()
                .lget(17).i32(18).op(OP.I32_GE_S).brIf(1)
                .lget(15).lget(17).op(OP.I32_ADD).i32(2).op(OP.I32_SHL).load32(L.fsSymMove).ltee(18)
                .i32(4).op(OP.I32_SHR_U).ltee(19)
                .i32(TWIST_N).op(OP.I32_MUL).lset(27) // nclBase
                .lget(16).lget(17).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.twistMove)
                .i32(4).op(OP.I32_SHL).lget(18).i32(15).op(OP.I32_AND).op(OP.I32_OR)
                .i32(1).op(OP.I32_SHL).load16u(L.twistConj).ltee(20)
                .lget(27).op(OP.I32_ADD).ltee(21) // nidx
                // get2(nidx) === 3
                .i32(2).op(OP.I32_SHR_U).load8u(L.prun3)
                .lget(21).i32(3).op(OP.I32_AND).i32(1).op(OP.I32_SHL)
                .op(OP.I32_SHR_U).i32(3).op(OP.I32_AND)
                .i32(3).op(OP.I32_EQ).if_();
  emitSet2Bit(fnBuildPrun3, 21, 4, 26);
  fnBuildPrun3
                  .lget(5).if_()
                    .lget(25).i32(2).op(OP.I32_SHL)
                    .lget(21).i32(3).op(OP.I32_SHL).lget(3).op(OP.I32_OR).store32(L.leList)
                    .lget(25).i32(1).op(OP.I32_ADD).lset(25)
                  .end()
                  .lget(6).op(OP.I32_EQZ).if_()
                    .lget(10).i32(2).op(OP.I32_SHL).lget(8).op(OP.I32_ADD)
                    .lget(21).store32(0)
                    .lget(10).i32(1).op(OP.I32_ADD).lset(10)
                  .end()
                  .lget(19).i32(1).op(OP.I32_SHL).load16u(L.fsSelfSym).ltee(22)
                  .i32(1).op(OP.I32_NE).if_()
                    .i32(1).lset(23) // s = 1
                    .block()
                      .loop()
                        .lget(23).i32(16).op(OP.I32_GE_S).brIf(1)
                        .lget(22).i32(1).lget(23).op(OP.I32_SHL).op(OP.I32_AND).if_()
                          .lget(27)
                          .lget(20).i32(4).op(OP.I32_SHL).lget(23).op(OP.I32_OR)
                          .i32(1).op(OP.I32_SHL).load16u(L.twistConj).op(OP.I32_ADD).ltee(24)
                          .i32(2).op(OP.I32_SHR_U).load8u(L.prun3)
                          .lget(24).i32(3).op(OP.I32_AND).i32(1).op(OP.I32_SHL)
                          .op(OP.I32_SHR_U).i32(3).op(OP.I32_AND)
                          .i32(3).op(OP.I32_EQ).if_();
  emitSet2Bit(fnBuildPrun3, 24, 4, 26);
  fnBuildPrun3
                            .lget(5).if_()
                              .lget(25).i32(2).op(OP.I32_SHL)
                              .lget(24).i32(3).op(OP.I32_SHL).lget(3).op(OP.I32_OR).store32(L.leList)
                              .lget(25).i32(1).op(OP.I32_ADD).lset(25)
                            .end()
                            .lget(6).op(OP.I32_EQZ).if_()
                              .lget(10).i32(2).op(OP.I32_SHL).lget(8).op(OP.I32_ADD)
                              .lget(24).store32(0)
                              .lget(10).i32(1).op(OP.I32_ADD).lset(10)
                            .end()
                          .end()
                        .end()
                        .lget(23).i32(1).op(OP.I32_ADD).lset(23)
                        .br(0)
                      .end()
                    .end()
                  .end()
                .end()
                .lget(17).i32(1).op(OP.I32_ADD).lset(17)
                .br(0)
              .end()
            .end()
            .lget(11).i32(1).op(OP.I32_ADD).lset(11)
            .br(0)
          .end()
        .end()
        // swap qSrc and qDst
        .lget(7).lset(26)
        .lget(8).lset(7)
        .lget(26).lset(8)
        .lget(10).lset(9)
        .lget(9).op(OP.I32_EQZ).brIf(1)
        .lget(2).i32(1).op(OP.I32_ADD).lset(2)
        .br(0)
      .end()
    .end()
    .lget(25);

  // --- Fn 8: buildCornerPdb(hCap=0) -> i32 (returns visited count < hCap) ---
  // Queue BFS for d = 0 .. hCap-2 (fills 8-bit cornerPdb 168*40320, unvisited stays hCap)
  // locals:
  //   1=d, 2=nd, 3=last, 4=qSrc, 5=qDst, 6=qn, 7=qnNext, 8=i, 9=cur,
  //   10=cl, 11=cp, 12=twRow, 13=cpRow, 14=m, 15=packed, 16=ncl, 17=ncp,
  //   18=nidx, 19=ss, 20=s, 21=sidx, 22=visited, 23=tmp, 24=nclBase
  const fnBuildCorner = new CodeEmitter();
  fnBuildCorner
    .i32(L.bfsQ0).lset(4)
    .i32(L.bfsQ1).lset(5)
    .i32(0).i32(0).store8(L.cornerPdb) // cornerPdb[0] = 0
    .lget(4).i32(0).store32(0)         // qSrc[0] = 0
    .i32(1).lset(6)                    // qn = 1
    .i32(1).lset(22)                   // visited = 1
    .i32(0).lset(1)                    // d = 0
    .block()
      .loop()
        .lget(1).lget(0).i32(2).op(OP.I32_SUB).op(OP.I32_GT_S).brIf(1) // d > hCap - 2
        .lget(1).lget(0).i32(2).op(OP.I32_SUB).op(OP.I32_EQ).lset(3)   // last
        .lget(1).i32(1).op(OP.I32_ADD).lset(2)                         // nd = d + 1
        .i32(0).lset(7) // qnNext = 0
        .i32(0).lset(8) // i = 0
        .block()
          .loop()
            .lget(8).lget(6).op(OP.I32_GE_S).brIf(1)
            .lget(8).i32(2).op(OP.I32_SHL).lget(4).op(OP.I32_ADD).load32(0).ltee(9)
            .i32(PERM_N).op(OP.I32_DIV_U).ltee(10)
            .i32(PERM_N).op(OP.I32_MUL).lset(11)
            .lget(9).lget(11).op(OP.I32_SUB).lset(11) // cp = cur - cl * PERM_N
            .lget(10).i32(18).op(OP.I32_MUL).lset(12) // twRow
            .lget(11).i32(18).op(OP.I32_MUL).lset(13) // cpRow
            .i32(0).lset(14) // m = 0
            .block()
              .loop()
                .lget(14).i32(18).op(OP.I32_GE_S).brIf(1)
                .lget(12).lget(14).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.twist16SymMove).ltee(15)
                .i32(4).op(OP.I32_SHR_U).ltee(16)
                .i32(PERM_N).op(OP.I32_MUL).lset(24) // nclBase
                .lget(13).lget(14).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.cpMoveAll)
                .i32(4).op(OP.I32_SHL).lget(15).i32(15).op(OP.I32_AND).op(OP.I32_OR)
                .i32(1).op(OP.I32_SHL).load16u(L.cpConj).ltee(17)
                .lget(24).op(OP.I32_ADD).ltee(18) // nidx
                .load8u(L.cornerPdb).lget(0).op(OP.I32_EQ).if_()
                  .lget(18).lget(2).store8(L.cornerPdb)
                  .lget(22).i32(1).op(OP.I32_ADD).lset(22)
                  .lget(3).op(OP.I32_EQZ).if_()
                    .lget(7).i32(2).op(OP.I32_SHL).lget(5).op(OP.I32_ADD)
                    .lget(18).store32(0)
                    .lget(7).i32(1).op(OP.I32_ADD).lset(7)
                  .end()
                  .lget(16).i32(1).op(OP.I32_SHL).load16u(L.twist16SelfSym).ltee(19)
                  .i32(1).op(OP.I32_NE).if_()
                    .i32(1).lset(20) // s = 1
                    .block()
                      .loop()
                        .lget(20).i32(16).op(OP.I32_GE_S).brIf(1)
                        .lget(19).i32(1).lget(20).op(OP.I32_SHL).op(OP.I32_AND).if_()
                          .lget(24)
                          .lget(17).i32(4).op(OP.I32_SHL).lget(20).op(OP.I32_OR)
                          .i32(1).op(OP.I32_SHL).load16u(L.cpConj).op(OP.I32_ADD).ltee(21)
                          .load8u(L.cornerPdb).lget(0).op(OP.I32_EQ).if_()
                            .lget(21).lget(2).store8(L.cornerPdb)
                            .lget(22).i32(1).op(OP.I32_ADD).lset(22)
                            .lget(3).op(OP.I32_EQZ).if_()
                              .lget(7).i32(2).op(OP.I32_SHL).lget(5).op(OP.I32_ADD)
                              .lget(21).store32(0)
                              .lget(7).i32(1).op(OP.I32_ADD).lset(7)
                            .end()
                          .end()
                        .end()
                        .lget(20).i32(1).op(OP.I32_ADD).lset(20)
                        .br(0)
                      .end()
                    .end()
                  .end()
                .end()
                .lget(14).i32(1).op(OP.I32_ADD).lset(14)
                .br(0)
              .end()
            .end()
            .lget(8).i32(1).op(OP.I32_ADD).lset(8)
            .br(0)
          .end()
        .end()
        .lget(4).lset(23)
        .lget(5).lset(4)
        .lget(23).lset(5)
        .lget(7).lset(6)
        .lget(6).op(OP.I32_EQZ).brIf(1)
        .lget(1).i32(1).op(OP.I32_ADD).lset(1)
        .br(0)
      .end()
    .end()
    .lget(22);

  const mod: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  const typeSec: number[] = [];
  pushUleb(typeSec, types.length);
  for (const [params, results] of types) {
    typeSec.push(0x60);
    pushUleb(typeSec, params.length);
    for (const p of params) typeSec.push(p);
    pushUleb(typeSec, results.length);
    for (const r of results) typeSec.push(r);
  }
  mod.push(...makeSection(1, typeSec));

  const pages = Math.ceil(L.totalBytes / 65536);
  const impSec: number[] = [];
  pushUleb(impSec, 2);
  pushStr(impSec, 'env'); pushStr(impSec, 'mem'); impSec.push(0x02, 0x00); pushUleb(impSec, pages);
  pushStr(impSec, 'env'); pushStr(impSec, 'onLeaf'); impSec.push(0x00); pushUleb(impSec, 0);
  mod.push(...makeSection(2, impSec));

  // fn 1..8 types: probeLe4(1), checkLeaf(0), enumRec(2), setState(3), getUsed(4), getAborted(4), buildPrun3(5), buildCornerPdb(1)
  const fnTypes = [1, 0, 2, 3, 4, 4, 5, 1];
  const fnSec: number[] = [];
  pushUleb(fnSec, fnTypes.length);
  for (const ti of fnTypes) pushUleb(fnSec, ti);
  mod.push(...makeSection(3, fnSec));

  const globSec: number[] = [];
  pushUleb(globSec, 5);
  for (let i = 0; i < 5; i++) {
    globSec.push(VAL_I32, 0x01, OP.I32_CONST, 0x00, OP.END);
  }
  mod.push(...makeSection(6, globSec));

  const exports: [string, number][] = [
    ['enumRec', FN_ENUMREC],
    ['setState', FN_SETSTATE],
    ['getUsed', FN_GETUSED],
    ['getAborted', FN_GETABORT],
    ['buildPrun3', FN_BUILD_PRUN3],
    ['buildCornerPdb', FN_BUILD_CORNER],
  ];
  const expSec: number[] = [];
  pushUleb(expSec, exports.length);
  for (const [name, idx] of exports) {
    pushStr(expSec, name);
    expSec.push(0x00);
    pushUleb(expSec, idx);
  }
  mod.push(...makeSection(7, expSec));

  const bodies = [
    encodeFuncBody(2, fnProbe),
    encodeFuncBody(5, fnCheckLeaf),
    encodeFuncBody(17, fnEnum),
    encodeFuncBody(0, fnSetState),
    encodeFuncBody(0, fnGetUsed),
    encodeFuncBody(0, fnGetAbort),
    encodeFuncBody(26, fnBuildPrun3),
    encodeFuncBody(24, fnBuildCorner),
  ];
  const codeSec: number[] = [];
  pushUleb(codeSec, bodies.length);
  for (const b of bodies) for (let i = 0; i < b.length; i++) codeSec.push(b[i]);
  mod.push(...makeSection(10, codeSec));

  return Uint8Array.from(mod);
}

export interface WasmFinisher {
  recPath: Int8Array;
  prun3: Uint8Array;
  prun3Le4: Int32Array;
  cornerPdb: Uint8Array;
  setState(used: number, cap: number, aborted: number, cp0: number, ss0: number): void;
  getUsed(): number;
  getAborted(): number;
  enumRec(
    depth: number, flip: number, twist: number, slice: number, cp: number,
    prevFace: number, prevPrevFace: number, at: number, goal: number,
  ): number;
}

export function createWasmFinisher(
  t: Tables,
  onLeaf: (at: number, cp: number, sp: number) => number,
): WasmFinisher {
  const L = computeLayout(t);
  const pages = Math.ceil(L.totalBytes / 65536);
  const memory = new WebAssembly.Memory({ initial: pages });
  const buf = memory.buffer;
  const u8 = new Uint8Array(buf);

  const recPath = new Int8Array(buf, L.recPath, 32);
  const isG1 = new Uint8Array(18);
  for (const m of PHASE2_MOVES) isG1[m] = 1;

  const allowedAll = new Uint8Array(buf, L.allowedAll, 49 * 20);
  const allowedNonG1 = new Uint8Array(buf, L.allowedNonG1, 49 * 10);
  const moveFace = new Uint8Array(buf, L.moveFace, 18);
  for (let m = 0; m < 18; m++) moveFace[m] = (m / 3) | 0;
  for (let pf = -1; pf <= 5; pf++) {
    for (let ppf = -1; ppf <= 5; ppf++) {
      const si = (pf + 1) * 7 + (ppf + 1);
      const bAll = si * 20;
      const bNG1 = si * 10;
      let cAll = 0;
      let cNG1 = 0;
      for (let face = 0; face < 6; face++) {
        if (face === pf) continue;
        if (pf >= 0 && (face % 3) === (pf % 3)) {
          if (face < pf) continue;
          if (ppf >= 0 && (face % 3) === (ppf % 3)) continue;
        }
        for (let p = 0; p < 3; p++) {
          const m = face * 3 + p;
          allowedAll[bAll + 1 + cAll++] = m;
          if (!isG1[m]) allowedNonG1[bNG1 + 1 + cNG1++] = m;
        }
      }
      allowedAll[bAll] = cAll;
      allowedNonG1[bNG1] = cNG1;
    }
  }

  const copyInto = (dstOff: number, src: ArrayBufferView): void => {
    u8.set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), dstOff);
  };
  copyInto(L.flipMove, t.flipMove);
  copyInto(L.twistMove, t.twistMove);
  copyInto(L.sliceMove, t.sliceMove);
  copyInto(L.pruneTwistSlice, t.pruneTwistSlice);

  const rawFsPacked = new Uint32Array(buf, L.rawFsPacked, t.rawFsToSym.length);
  for (let i = 0; i < t.rawFsToSym.length; i++) {
    rawFsPacked[i] = (t.rawFsToSym[i] & 0xfffff) | (t.pruneFlipSlice[i] << 20);
  }
  copyInto(L.twistConj, t.twistConj);
  copyInto(L.fsSymMove, t.fsSymMove);
  copyInto(L.fsSelfSym, t.fsSelfSym);
  copyInto(L.twistSymToRep, t.twistSymToRep);
  copyInto(L.twistClassOf, t.twistClassOf);
  copyInto(L.flipBySym, t.flipBySym);
  copyInto(L.pruneTwistFlip, t.pruneTwistFlip);
  copyInto(L.cpMoveAll, t.cpMoveAll);
  copyInto(L.ssMoveAll, t.ssMoveAll);
  copyInto(L.pruneCpSp, t.pruneCpSp);
  copyInto(L.twist16ToSym, t.twist16ToSym);
  copyInto(L.twist16SelfSym, t.twist16SelfSym);
  copyInto(L.twist16SymMove, t.twist16SymMove);
  copyInto(L.cpConj, t.cpConj);

  // Initialize prun3 (2-bit: 0xff = 3 = >=hCap) and cornerPdb (8-bit: CORNER_PDB_CAP)
  const prun3View = new Uint8Array(buf, L.prun3, L.prun3Bytes);
  prun3View.fill(0xff);
  const cornerPdbView = new Uint8Array(buf, L.cornerPdb, L.cornerPdbBytes);
  cornerPdbView.fill(CORNER_PDB_CAP);

  const bytes = buildWasmBytes(L);
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, { env: { mem: memory, onLeaf } });
  const ex = inst.exports as unknown as {
    enumRec: WasmFinisher['enumRec'];
    setState: WasmFinisher['setState'];
    getUsed: WasmFinisher['getUsed'];
    getAborted: WasmFinisher['getAborted'];
    buildPrun3: (startClass: number, hCap: number) => number;
    buildCornerPdb: (hCap: number) => number;
  };

  // Build 2-bit prun3 + leList directly inside WebAssembly.Memory via Queue BFS
  const startClass = t.rawFsToSym[SLICE_GOAL] >>> 4;
  const leCount = ex.buildPrun3(startClass, t.prun3Cap);
  const leListView = new Int32Array(buf, L.leList, leCount);
  const prun3Le4View = new Int32Array(buf, L.prun3Le4, LE4_TABLE_LEN);
  prun3Le4View.fill(-1);
  const leMask = L.prun3Le4Mask;
  for (let i = 0; i < leCount; i++) {
    const e = leListView[i];
    let slot = Math.imul(e >>> 3, 2654435761) & leMask;
    while (prun3Le4View[slot] !== -1) slot = (slot + 1) & leMask;
    prun3Le4View[slot] = e;
  }

  // Build 8-bit 16-symmetry cornerPDB directly inside WebAssembly.Memory via Queue BFS
  ex.buildCornerPdb(CORNER_PDB_CAP);

  // Zero-copy expose tables back to JS Solver
  t.prun3 = prun3View;
  t.prun3Le4 = prun3Le4View;
  t.cornerPdb = cornerPdbView;

  return {
    recPath,
    prun3: prun3View,
    prun3Le4: prun3Le4View,
    cornerPdb: cornerPdbView,
    setState: ex.setState,
    getUsed: ex.getUsed,
    getAborted: ex.getAborted,
    enumRec: ex.enumRec,
  };
}
