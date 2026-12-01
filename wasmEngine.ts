import {
  SLICE_N, TWIST_N, SLICE_PERM_N, SLICE_GOAL, PHASE2_MOVES,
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
  I32_REM_U: 0x70,
  I32_AND: 0x71,
  I32_SHL: 0x74,
  I32_SHR_U: 0x76,
} as const;

const VAL_I32 = 0x7f;
const VOID = 0x40;

function pushUleb(out: number[], v: number): void {
  let n = v >>> 0;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
}

function pushSleb(out: number[], v: number): void {
  let n = v | 0;
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0);
    out.push(done ? b : b | 0x80);
    if (done) break;
  }
}

function pushStr(out: number[], s: string): void {
  pushUleb(out, s.length);
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
}

function makeSection(id: number, body: number[]): number[] {
  const sec: number[] = [id];
  pushUleb(sec, body.length);
  for (let i = 0; i < body.length; i++) sec.push(body[i]);
  return sec;
}

class CodeEmitter {
  readonly bytes: number[] = [];
  op(code: number): this { this.bytes.push(code); return this; }
  i32(v: number): this { this.bytes.push(OP.I32_CONST); pushSleb(this.bytes, v); return this; }
  lget(idx: number): this { this.bytes.push(OP.LOCAL_GET); pushUleb(this.bytes, idx); return this; }
  lset(idx: number): this { this.bytes.push(OP.LOCAL_SET); pushUleb(this.bytes, idx); return this; }
  ltee(idx: number): this { this.bytes.push(OP.LOCAL_TEE); pushUleb(this.bytes, idx); return this; }
  gget(idx: number): this { this.bytes.push(OP.GLOBAL_GET); pushUleb(this.bytes, idx); return this; }
  gset(idx: number): this { this.bytes.push(OP.GLOBAL_SET); pushUleb(this.bytes, idx); return this; }
  call(idx: number): this { this.bytes.push(OP.CALL); pushUleb(this.bytes, idx); return this; }
  block(ty: number = VOID): this { this.bytes.push(OP.BLOCK, ty); return this; }
  loop(ty: number = VOID): this { this.bytes.push(OP.LOOP, ty); return this; }
  if_(ty: number = VOID): this { this.bytes.push(OP.IF, ty); return this; }
  else_(): this { this.bytes.push(OP.ELSE); return this; }
  end(): this { this.bytes.push(OP.END); return this; }
  br(depth: number): this { this.bytes.push(OP.BR); pushUleb(this.bytes, depth); return this; }
  brIf(depth: number): this { this.bytes.push(OP.BR_IF); pushUleb(this.bytes, depth); return this; }
  load32(offset = 0): this { this.bytes.push(OP.I32_LOAD, 2); pushUleb(this.bytes, offset); return this; }
  load16u(offset = 0): this { this.bytes.push(OP.I32_LOAD16_U, 1); pushUleb(this.bytes, offset); return this; }
  load8u(offset = 0): this { this.bytes.push(OP.I32_LOAD8_U, 0); pushUleb(this.bytes, offset); return this; }
  load8s(offset = 0): this { this.bytes.push(OP.I32_LOAD8_S, 0); pushUleb(this.bytes, offset); return this; }
  store8(offset = 0): this { this.bytes.push(OP.I32_STORE8, 0); pushUleb(this.bytes, offset); return this; }
}

function encodeFuncBody(extraI32Locals: number, code: CodeEmitter): number[] {
  const body: number[] = [];
  if (extraI32Locals > 0) {
    pushUleb(body, 1);
    pushUleb(body, extraI32Locals);
    body.push(VAL_I32);
  } else {
    pushUleb(body, 0);
  }
  for (let i = 0; i < code.bytes.length; i++) body.push(code.bytes[i]);
  body.push(OP.END);
  const out: number[] = [];
  pushUleb(out, body.length);
  for (let i = 0; i < body.length; i++) out.push(body[i]);
  return out;
}

function align8(n: number): number {
  return (n + 7) & ~7;
}

function moveAllowedHost(face: number, prevFace: number, prevPrevFace: number): boolean {
  if (face === prevFace) return false;
  if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) return false;
  if (prevFace >= 0 && face - prevFace === -3) return false;
  return true;
}

interface Layout {
  totalBytes: number;
  recPath: number;
  // Precomputed flat move lists indexed by ((prevFace + 1) * 7 + (prevPrevFace + 1)) * 20:
  // byte 0 = count, bytes 1..count = move m (0..17), in exact (face 0..5, power 0..2) order.
  allowedAll: number;
  allowedNonG1: number;
  moveFace: number; // 18 bytes: m -> face
  flipMove: number;
  twistMove: number;
  sliceMove: number;
  pruneTwistSlice: number;
  // Packed rawFsToSym: bits 0..3 = sym, bits 4..19 = fsClass, bits 20..27 = pruneFlipSlice[fsIdx]
  rawFsPacked: number;
  twistConj: number;
  prun3: number;
  prun3Le4: number;
  twistSymToRep: number;
  twistClassOf: number;
  flipBySym: number;
  pruneTwistFlip: number;
  cpMoveAll: number;
  ssMoveAll: number;
  pruneCpSp: number;
  le4Mask: number;
  prun3Cap: number;
}

function computeLayout(t: Tables): Layout {
  let off = 0;
  const alloc = (bytes: number): number => {
    const start = align8(off);
    off = start + bytes;
    return start;
  };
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
  const prun3 = alloc(t.prun3.byteLength);
  const prun3Le4 = alloc(t.prun3Le4.byteLength);
  const twistSymToRep = alloc(t.twistSymToRep.byteLength);
  const twistClassOf = alloc(t.twistClassOf.byteLength);
  const flipBySym = alloc(t.flipBySym.byteLength);
  const pruneTwistFlip = alloc(t.pruneTwistFlip.byteLength);
  const cpMoveAll = alloc(t.cpMoveAll.byteLength);
  const ssMoveAll = alloc(t.ssMoveAll.byteLength);
  const pruneCpSp = alloc(t.pruneCpSp.byteLength);
  return {
    totalBytes: align8(off),
    recPath, allowedAll, allowedNonG1, moveFace,
    flipMove, twistMove, sliceMove,
    pruneTwistSlice, rawFsPacked,
    twistConj, prun3, prun3Le4,
    twistSymToRep, twistClassOf, flipBySym, pruneTwistFlip,
    cpMoveAll, ssMoveAll, pruneCpSp,
    le4Mask: t.prun3Le4.length - 1,
    prun3Cap: t.prun3Cap,
  };
}

function buildWasmBytes(L: Layout): Uint8Array {
  const G_USED = 0;
  const G_CAP = 1;
  const G_ABORT = 2;
  const G_CP0 = 3;
  const G_SS0 = 4;

  // 0: import env.onLeaf(at, cp, sp) -> i32
  // 1: prun3ProbeLe4(idx) -> i32   (cold hash probe only when v===0 && rem<6)
  // 2: checkLeaf(at, goal) -> i32
  // 3: enumRec(depth, flip, twist, slice, prevFace, prevPrevFace, at, goal) -> i32
  // 4: setState(used, cap, aborted, cp0, ss0) -> void
  // 5: getUsed() -> i32
  // 6: getAborted() -> i32
  const FN_ONLEAF = 0;
  const FN_PROBE_LE4 = 1;
  const FN_CHECKLEAF = 2;
  const FN_ENUMREC = 3;
  const FN_SETSTATE = 4;
  const FN_GETUSED = 5;
  const FN_GETABORT = 6;

  const types: [number[], number[]][] = [
    [[VAL_I32, VAL_I32, VAL_I32], [VAL_I32]], // 0: onLeaf
    [[VAL_I32], [VAL_I32]],                   // 1: prun3ProbeLe4
    [[VAL_I32, VAL_I32], [VAL_I32]],          // 2: checkLeaf
    [[VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]], // 3: enumRec
    [[VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], []], // 4: setState
    [[], [VAL_I32]],                          // 5: getUsed, getAborted
  ];

  // --- Fn 1: prun3ProbeLe4(idx=0) -> i32 ---
  // locals: 1=slot, 2=entry
  const fnProbe = new CodeEmitter();
  fnProbe
    .lget(0).i32(2654435761 | 0).op(OP.I32_MUL).i32(L.le4Mask).op(OP.I32_AND).lset(1)
    .loop()
      .lget(1).i32(2).op(OP.I32_SHL).load32(L.prun3Le4).ltee(2)
      .i32(-1).op(OP.I32_EQ).if_()
        .i32(L.prun3Cap - 3).op(OP.RETURN)
      .end()
      .lget(2).i32(3).op(OP.I32_SHR_U).lget(0).op(OP.I32_EQ).if_()
        .lget(2).i32(7).op(OP.I32_AND).op(OP.RETURN)
      .end()
      .lget(1).i32(1).op(OP.I32_ADD).i32(L.le4Mask).op(OP.I32_AND).lset(1)
      .br(0)
    .end()
    .i32(L.prun3Cap - 3);

  // --- Fn 2: checkLeaf(at=0, goal=1) -> i32 ---
  // locals: 2=cp, 3=ss, 4=j, 5=m, 6=sp, 7=maxDepth2
  const fnCheckLeaf = new CodeEmitter();
  fnCheckLeaf
    .lget(1).lget(0).op(OP.I32_SUB).lset(7)
    .gget(G_CP0).lset(2)
    .gget(G_SS0).lset(3)
    .i32(0).lset(4)
    .block()
      .loop()
        .lget(4).lget(0).op(OP.I32_GE_S).brIf(1)
        .lget(4).load8s(L.recPath).lset(5)
        .lget(2).i32(18).op(OP.I32_MUL).lget(5).op(OP.I32_ADD).i32(1).op(OP.I32_SHL)
        .load16u(L.cpMoveAll).lset(2)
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

  // --- Fn 3: enumRec(depth=0, flip=1, twist=2, slice=3, prevFace=4, prevPrevFace=5, at=6, goal=7) -> i32 ---
  // locals:
  // 8=ptr, 9=endPtr, 10=m, 11=nf, 12=nt, 13=ns, 14=rem1, 15=fBase, 16=tBase, 17=sBase, 18=packed, 19=idx3, 20=v
  const fnEnum = new CodeEmitter();
  fnEnum
    .gget(G_ABORT).if_().i32(0).op(OP.RETURN).end()
    .gget(G_USED).i32(1).op(OP.I32_ADD).ltee(10).gset(G_USED)
    .lget(10).gget(G_CAP).op(OP.I32_GT_S).if_()
      .i32(1).gset(G_ABORT).i32(0).op(OP.RETURN)
    .end()
    // if (depth === 0)
    .lget(0).op(OP.I32_EQZ).if_()
      .lget(1).op(OP.I32_EQZ).if_()
        .lget(2).op(OP.I32_EQZ).if_()
          .lget(3).i32(SLICE_GOAL).op(OP.I32_EQ).if_()
            .lget(6).lget(7).call(FN_CHECKLEAF).op(OP.RETURN)
          .end()
        .end()
      .end()
      .i32(1).op(OP.RETURN)
    .end()
    // Precompute fBase, tBase, sBase
    .lget(1).i32(18).op(OP.I32_MUL).lset(15)
    .lget(2).i32(18).op(OP.I32_MUL).lset(16)
    .lget(3).i32(18).op(OP.I32_MUL).lset(17)
    // stateIdx = (prevFace + 1) * 7 + (prevPrevFace + 1) -> stored in local 8
    .lget(4).i32(1).op(OP.I32_ADD).i32(7).op(OP.I32_MUL)
    .lget(5).i32(1).op(OP.I32_ADD).op(OP.I32_ADD).lset(8)
    // if (depth === 1): iterate ONLY precomputed allowedNonG1 moves (<= 8 moves!)
    .lget(0).i32(1).op(OP.I32_EQ).if_()
      // ptr = stateIdx * 10
      .lget(8).i32(10).op(OP.I32_MUL).ltee(8)
      .load8u(L.allowedNonG1).lget(8).op(OP.I32_ADD).lset(9) // endPtr = ptr + count
      .lget(8).i32(1).op(OP.I32_ADD).lset(8) // ptr = start of moves
      .block()
        .loop()
          .lget(8).lget(9).op(OP.I32_GT_S).brIf(1)
          .block()
            .lget(8).load8u(L.allowedNonG1).lset(10) // m
            // sliceMove[sBase + m] === SLICE_GOAL
            .lget(17).lget(10).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.sliceMove)
            .i32(SLICE_GOAL).op(OP.I32_NE).brIf(0)
            // flipMove[fBase + m] === 0
            .lget(15).lget(10).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.flipMove)
            .brIf(0)
            // twistMove[tBase + m] === 0
            .lget(16).lget(10).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.twistMove)
            .brIf(0)
            // ++gUsed > gCap
            .gget(G_USED).i32(1).op(OP.I32_ADD).ltee(11).gset(G_USED)
            .lget(11).gget(G_CAP).op(OP.I32_GT_S).if_()
              .i32(1).gset(G_ABORT).i32(0).op(OP.RETURN)
            .end()
            .lget(6).lget(10).store8(L.recPath)
            .lget(6).i32(1).op(OP.I32_ADD).lget(7).call(FN_CHECKLEAF)
            .op(OP.I32_EQZ).if_().i32(0).op(OP.RETURN).end()
          .end()
          .lget(8).i32(1).op(OP.I32_ADD).lset(8)
          .br(0)
        .end()
      .end()
      .i32(1).op(OP.RETURN)
    .end()
    // General case: depth >= 2, rem1 = depth - 1
    .lget(0).i32(1).op(OP.I32_SUB).lset(14)
    // ptr = stateIdx * 20
    .lget(8).i32(20).op(OP.I32_MUL).ltee(8)
    .load8u(L.allowedAll).lget(8).op(OP.I32_ADD).lset(9) // endPtr = ptr + count
    .lget(8).i32(1).op(OP.I32_ADD).lset(8)
    .block()
      .loop()
        .lget(8).lget(9).op(OP.I32_GT_S).brIf(1)
        .block()
          .lget(8).load8u(L.allowedAll).lset(10) // m
          // nf = flipMove[fBase + m], ns = sliceMove[sBase + m]
          .lget(15).lget(10).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.flipMove).lset(11)
          .lget(17).lget(10).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.sliceMove).lset(13)
          // Single cache-line load: packed = rawFsPacked[nf * 495 + ns]
          // bits 20..27 = pruneFlipSlice, bits 4..19 = fsClass, bits 0..3 = sym
          .lget(11).i32(SLICE_N).op(OP.I32_MUL).lget(13).op(OP.I32_ADD).i32(2).op(OP.I32_SHL)
          .load32(L.rawFsPacked).ltee(18)
          // if ((packed >>> 20) > rem1) continue
          .i32(20).op(OP.I32_SHR_U).lget(14).op(OP.I32_GT_S).brIf(0)
          // nt = twistMove[tBase + m]
          .lget(16).lget(10).op(OP.I32_ADD).i32(1).op(OP.I32_SHL).load16u(L.twistMove).lset(12)
          // if (pruneTwistSlice[nt * 495 + ns] > rem1) continue
          .lget(12).i32(SLICE_N).op(OP.I32_MUL).lget(13).op(OP.I32_ADD).load8u(L.pruneTwistSlice)
          .lget(14).op(OP.I32_GT_S).brIf(0)
          // if (rem1 < prun3Cap) check 35MB 2-bit prun3 inline; else check pruneTwistFlip
          .lget(14).i32(L.prun3Cap).op(OP.I32_LT_S).if_()
            // idx3 = ((packed >>> 4) & 0xFFFF) * TWIST_N + twistConj[(nt << 4) + (packed & 15)]
            .lget(18).i32(4).op(OP.I32_SHR_U).i32(0xffff).op(OP.I32_AND).i32(TWIST_N).op(OP.I32_MUL)
            .lget(12).i32(4).op(OP.I32_SHL).lget(18).i32(15).op(OP.I32_AND).op(OP.I32_ADD)
            .i32(1).op(OP.I32_SHL).load16u(L.twistConj).op(OP.I32_ADD).ltee(19)
            // v = (prun3[idx3 >>> 2] >>> ((idx3 & 3) << 1)) & 3
            .i32(2).op(OP.I32_SHR_U).load8u(L.prun3)
            .lget(19).i32(3).op(OP.I32_AND).i32(1).op(OP.I32_SHL)
            .op(OP.I32_SHR_U).i32(3).op(OP.I32_AND).ltee(20)
            // if (v !== 0): h3 = (prun3Cap - 3) + v; if (h3 > rem1) continue
            .if_()
              .lget(20).i32(L.prun3Cap - 3).op(OP.I32_ADD).lget(14).op(OP.I32_GT_S).brIf(2)
            .else_()
              // v === 0: if (rem1 >= 6) h3 = prun3Cap - 3 (= 6 <= rem1, passes!); else probe le4
              .lget(14).i32(6).op(OP.I32_LT_S).if_()
                .lget(19).call(FN_PROBE_LE4).lget(14).op(OP.I32_GT_S).brIf(3)
              .end()
            .end()
          .else_()
            .lget(12).i32(1).op(OP.I32_SHL).load16u(L.twistClassOf).i32(11).op(OP.I32_SHL)
            .lget(11).i32(3).op(OP.I32_SHL).lget(12).load8u(L.twistSymToRep).op(OP.I32_ADD)
            .i32(1).op(OP.I32_SHL).load16u(L.flipBySym).op(OP.I32_ADD)
            .load8u(L.pruneTwistFlip).lget(14).op(OP.I32_GT_S).brIf(1)
          .end()
          // recPath[at] = m
          .lget(6).lget(10).store8(L.recPath)
          // recurse enumRec(rem1, nf, nt, ns, moveFace[m], prevFace, at + 1, goal)
          .lget(14).lget(11).lget(12).lget(13)
          .lget(10).load8u(L.moveFace).lget(4)
          .lget(6).i32(1).op(OP.I32_ADD).lget(7)
          .call(FN_ENUMREC)
          .op(OP.I32_EQZ).if_().i32(0).op(OP.RETURN).end()
        .end()
        .lget(8).i32(1).op(OP.I32_ADD).lset(8)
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

  const fnTypes = [1, 2, 3, 4, 5, 5];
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
    encodeFuncBody(6, fnCheckLeaf),
    encodeFuncBody(13, fnEnum),
    encodeFuncBody(0, fnSetState),
    encodeFuncBody(0, fnGetUsed),
    encodeFuncBody(0, fnGetAbort),
  ];
  const codeSec: number[] = [];
  pushUleb(codeSec, bodies.length);
  for (const b of bodies) for (let i = 0; i < b.length; i++) codeSec.push(b[i]);
  mod.push(...makeSection(10, codeSec));

  return Uint8Array.from(mod);
}

export interface WasmFinisher {
  recPath: Int8Array;
  setState(used: number, cap: number, aborted: number, cp0: number, ss0: number): void;
  getUsed(): number;
  getAborted(): number;
  enumRec(
    depth: number, flip: number, twist: number, slice: number,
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

  // Populate precomputed allowed move lists
  const allowedAll = new Uint8Array(buf, L.allowedAll, 49 * 20);
  const allowedNonG1 = new Uint8Array(buf, L.allowedNonG1, 49 * 10);
  const moveFace = new Uint8Array(buf, L.moveFace, 18);
  for (let m = 0; m < 18; m++) moveFace[m] = (m / 3) | 0;
  for (let pf = -1; pf <= 5; pf++) {
    for (let ppf = -1; ppf <= 5; ppf++) {
      const si = (pf + 1) * 7 + (ppf + 1);
      const bAll = si * 20;
      const bNg1 = si * 10;
      let cAll = 0;
      let cNg1 = 0;
      for (let face = 0; face < 6; face++) {
        if (!moveAllowedHost(face, pf, ppf)) continue;
        for (let power = 0; power < 3; power++) {
          const m = face * 3 + power;
          allowedAll[bAll + 1 + cAll++] = m;
          if (isG1[m] === 0) allowedNonG1[bNg1 + 1 + cNg1++] = m;
        }
      }
      allowedAll[bAll] = cAll;
      allowedNonG1[bNg1] = cNg1;
    }
  }

  // Pack pruneFlipSlice[i] into bits 20..27 of rawFsToSym[i] for single-load cache efficiency
  const rawPacked = new Int32Array(buf, L.rawFsPacked, t.rawFsToSym.length);
  const rawSrc = t.rawFsToSym;
  const pfs = t.pruneFlipSlice;
  for (let i = 0; i < rawSrc.length; i++) {
    rawPacked[i] = rawSrc[i] | (pfs[i] << 20);
  }

  const copyBytes = (src: ArrayBufferView, offset: number): void => {
    u8.set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), offset);
  };
  copyBytes(t.flipMove, L.flipMove);
  copyBytes(t.twistMove, L.twistMove);
  copyBytes(t.sliceMove, L.sliceMove);
  copyBytes(t.pruneTwistSlice, L.pruneTwistSlice);
  copyBytes(t.twistConj, L.twistConj);
  copyBytes(t.prun3, L.prun3);
  copyBytes(t.prun3Le4, L.prun3Le4);
  copyBytes(t.twistSymToRep, L.twistSymToRep);
  copyBytes(t.twistClassOf, L.twistClassOf);
  copyBytes(t.flipBySym, L.flipBySym);
  copyBytes(t.pruneTwistFlip, L.pruneTwistFlip);
  copyBytes(t.cpMoveAll, L.cpMoveAll);
  copyBytes(t.ssMoveAll, L.ssMoveAll);
  copyBytes(t.pruneCpSp, L.pruneCpSp);

  const wasmBytes = buildWasmBytes(L);
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, { env: { mem: memory, onLeaf } });
  const ex = inst.exports as {
    enumRec: WasmFinisher['enumRec'];
    setState: WasmFinisher['setState'];
    getUsed: WasmFinisher['getUsed'];
    getAborted: WasmFinisher['getAborted'];
  };
  return {
    recPath,
    setState: ex.setState,
    getUsed: ex.getUsed,
    getAborted: ex.getAborted,
    enumRec: ex.enumRec,
  };
}
