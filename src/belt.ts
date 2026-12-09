import { createHash } from "node:crypto";
import { demand } from "./line.js";
import { id, integer, type Registry, type Venue } from "./registry.js";
import type { Schedule, ScreenCue } from "./schedule.js";
import { measureWidth } from "./quality.js";

/**
 * 安全带表（画面安全区登记）。
 *
 * 表带按影片相对毫秒描述逐段画面占用：网格行号自上而下从 1 编号到
 * venue.lines，`occupied` 是原画面（例如节目自带双语地名条）已经占用的行，
 * 字幕必须避开。同一条字幕在其整个可见片段内只允许一个落位，因此跨越画面
 * 变化的字幕要取所有相交段可行起点的交集；任何切块、重排都不得改变最终可用行。
 */

export const BELT_SCHEMA = 1;
export const BELT_SEGMENT_LIMIT = 512;

export interface BeltSegment {
  id: string;
  /** 影片相对开始时刻（毫秒，半开区间） */
  start: number;
  /** 影片相对结束时刻（毫秒） */
  end: number;
  /** 被原画面占用的网格行号（1 起，自上而下），已去重排序 */
  occupied: number[];
  /** 表上声明的上缘可留行数（可选，需与 occupied 几何一致） */
  top: number | null;
  /** 表上声明的下缘可留行数（可选，需与 occupied 几何一致） */
  bottom: number | null;
  note: string | null;
}

export interface BeltTable {
  schema: 1;
  id: string;
  film: string;
  venue: string;
  version: string;
  segments: BeltSegment[];
  /** 规范化内容摘要：段排序、占用行排序后复算，与登记顺序无关 */
  digest: string;
}

export type BeltDecision = "keep" | "relocate" | "blocked";
export type CoverageState = "full" | "partial" | "none";

export interface SegmentFit {
  id: string;
  start: number;
  end: number;
  occupied: number[];
  /** 该段内能够放下本字幕行数的全部起始行 */
  feasible: number[];
  /** 原偏好落位在该段是否合规 */
  preferredFits: boolean;
  /** 最终落位在该段是否合规（blocked 时为 false） */
  chosenFits: boolean;
  /** 偏好块在该段撞上的占用行 */
  preferredConflicts: number[];
  /** 最终块在该段撞上的占用行 */
  chosenConflicts: number[];
  /** 由占用几何推出的上/下缘连续空闲行数 */
  topFree: number;
  bottomFree: number;
  note: string | null;
}

export interface TimeGap {
  from: number;
  to: number;
}

export interface Relocation {
  /** 原偏好起始行（作者 line 或缺省底边） */
  from: number;
  /** 实际起始行 */
  to: number;
  distance: number;
  /** 迫使改位的表带段编号 */
  segments: string[];
  /** 字幕片段内跨过的画面变化边界时刻（影片相对） */
  boundaries: { at: number; before: string; after: string }[];
  /** 新落位自字幕片段开始即生效，整条话显示期间不再跳动 */
  effectiveAt: number;
}

export interface Readability {
  rows: number;
  characters: number;
  duration: number;
  speed: number;
  requiredMs: number;
  ok: boolean;
}

export interface CuePlacement {
  /** 输出片段的稳定键：字幕编号 @ 场次绝对开始时刻 */
  key: string;
  cue: string;
  /** 场次绝对时刻 */
  start: number;
  end: number;
  /** 影片相对的实际显示区间（剪裁静默后） */
  filmStart: number;
  filmEnd: number;
  rows: number;
  align: "start" | "center" | "end";
  /** 原件登记的 line；null 表示字幕机默认底部 */
  authoredLine: number | null;
  /** 未受表带约束时的偏好起始行 */
  preferredLine: number;
  /** 实际落位起始行；blocked 时为 null */
  line: number | null;
  decision: BeltDecision;
  /** 实际落位是否就是原位置 */
  kept: boolean;
  /** 机器可读原因码 */
  reason:
    | "clear"
    | "picture_occupied"
    | "segment_full"
    | "crossing_incompatible"
    | "too_many_rows";
  coverage: CoverageState;
  /** 未被任何表带段覆盖的影片相对区间 */
  gaps: TimeGap[];
  /** 相交的表带段逐段核对结果（出处） */
  segments: SegmentFit[];
  /** 引用到的表带段编号（实际落位依据的出处） */
  sources: string[];
  relocation: Relocation | null;
  readability: Readability;
}

export interface BeltViolation {
  code: "belt_incomplete" | "belt_no_position";
  id: string;
  key: string;
  start: number;
  end: number;
  filmStart: number;
  filmEnd: number;
  segments: string[];
  gaps?: TimeGap[];
  reason?: CuePlacement["reason"];
  message: string;
}

export interface BeltPlan {
  table: BeltTable | null;
  digest: string | null;
  show: string;
  film: string;
  venue: string;
  venueLines: number;
  complete: boolean;
  ready: boolean;
  placements: CuePlacement[];
  violations: BeltViolation[];
  counts: { keep: number; relocate: number; blocked: number; covered: number; uncovered: number };
}

function asRecord(value: unknown, code: string, group: string, index = 0): Record<string, unknown> {
  demand(value !== null && typeof value === "object" && !Array.isArray(value),
    code, index, 0, group + "需要对象记录");
  return value as Record<string, unknown>;
}

function pick(row: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (Object.hasOwn(row, key)) return row[key];
  return undefined;
}

function optionalName(value: unknown, group: string): string | null {
  if (value === undefined || value === null) return null;
  demand(typeof value === "string" && value.trim() && value.length <= 180 &&
    !/[\u0000-\u001f]/.test(value), "belt_note", 0, 0, group + "备注为空、太长或包含控制字符");
  return value.normalize("NFC");
}

function lineArray(value: unknown, grid: number, code: string, index: number): number[] {
  demand(Array.isArray(value) && value.length <= grid, code, index, 0,
    "行号必须是数组，且不超过场地网格行数");
  const lines = value.map(item => integer(item, 1, grid, code));
  demand(new Set(lines).size === lines.length, code, index, 0, "同一表带段的行号重复登记");
  return [...lines].sort((a, b) => a - b);
}

function edgeCapacity(value: unknown, grid: number): number | null {
  if (value === undefined || value === null) return null;
  return integer(value, 0, grid, "belt_capacity");
}

/** 由占用行几何推导上缘/下缘连续空闲行数。 */
export function edgeFree(occupied: readonly number[], grid: number): { top: number; bottom: number } {
  const set = new Set(occupied);
  let top = 0;
  while (top < grid && !set.has(top + 1)) top++;
  let bottom = 0;
  while (bottom < grid && !set.has(grid - bottom)) bottom++;
  return { top, bottom };
}

const OCCUPIED_KEYS = ["occupied", "occupiedLines", "blocked", "blockedLines", "taken", "lines"];
const FREE_KEYS = ["free", "freeLines", "safe", "safeLines", "available", "availableLines"];

function segment(raw: unknown, grid: number, index: number): BeltSegment {
  const row = asRecord(raw, "belt_segment", "安全带表段落", index);
  const segmentId = id(pick(row, ["id", "segment", "key"]), "belt_segment");
  const start = integer(pick(row, ["start", "from", "begin"]), 0, 35_999_999, "belt_time");
  const end = integer(pick(row, ["end", "to", "finish"]), start + 1, 36_000_000, "belt_time");
  const declaredTop = edgeCapacity(pick(row, ["top", "topLines", "freeTop", "topFree"]), grid);
  const declaredBottom = edgeCapacity(pick(row, ["bottom", "bottomLines", "freeBottom", "bottomFree"]), grid);

  let occupied: number[];
  const occupiedRaw = pick(row, OCCUPIED_KEYS);
  const freeRaw = pick(row, FREE_KEYS);
  if (occupiedRaw !== undefined) {
    occupied = lineArray(occupiedRaw, grid, "belt_occupied", index);
  } else if (freeRaw !== undefined) {
    // 有的表带直接登记“可留行”，占用行取网格补集。
    const free = new Set(lineArray(freeRaw, grid, "belt_free", index));
    occupied = [];
    for (let line = 1; line <= grid; line++) if (!free.has(line)) occupied.push(line);
  } else {
    // 仅登记上/下缘容量时，反推被原画面占用的中间行。
    const top = declaredTop ?? 0;
    const bottom = declaredBottom ?? 0;
    demand(top + bottom <= grid, "belt_capacity", index, 0, "上缘与下缘可留行数之和超过场地网格");
    occupied = [];
    for (let line = top + 1; line <= grid - bottom; line++) occupied.push(line);
  }
  if (declaredTop !== null || declaredBottom !== null) {
    const derived = edgeFree(occupied, grid);
    demand(declaredTop === null || declaredTop === derived.top, "belt_capacity", index, 0,
      "段落 " + segmentId + " 的上方可留行数与占用行不一致");
    demand(declaredBottom === null || declaredBottom === derived.bottom, "belt_capacity", index, 0,
      "段落 " + segmentId + " 的下方可留行数与占用行不一致");
  }
  const note = optionalName(pick(row, ["note", "label", "purpose", "reason"]), "表带备注");
  return { id: segmentId, start, end, occupied, top: declaredTop, bottom: declaredBottom, note };
}

function canonicalDigest(table: Omit<BeltTable, "digest">): string {
  const segments = [...table.segments]
    .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : Number(a.id > b.id)))
    .map(row => ({ id: row.id, start: row.start, end: row.end, occupied: row.occupied }));
  return createHash("sha256").update(JSON.stringify({
    schema: BELT_SCHEMA, film: table.film, venue: table.venue, version: table.version, segments,
  })).digest("hex");
}

/**
 * 解析并核对一份安全带表。给了 Registry 时同时核对影片、场地登记和网格行数；
 * 表带段按开始时刻排序，相邻可接，重叠视为登记冲突。
 */
export function readBelt(value: unknown, registry?: Registry): BeltTable {
  const root = asRecord(value, "belt", "安全带表");
  const schema = pick(root, ["schema", "versionSchema"]);
  demand(schema === undefined || schema === BELT_SCHEMA, "belt_schema", 0, 0,
    "安全带表版本不受支持");
  const tableId = id(pick(root, ["id", "name", "table", "tableId"]), "belt");
  let filmValue = pick(root, ["film", "filmId", "movie"]);
  let venueValue = pick(root, ["venue", "venueId", "site"]);
  const showValue = pick(root, ["show", "showId"]);
  if ((filmValue === undefined || venueValue === undefined) && showValue !== undefined && registry) {
    const located = registry.forShow(id(showValue, "show"));
    filmValue ??= located.film.id;
    venueValue ??= located.venue.id;
  }
  const film = id(filmValue, "belt_film");
  const venue = id(venueValue, "belt_venue");
  const version = id(pick(root, ["version", "revision", "edition"]), "belt_version");
  const rawSegments = pick(root, ["segments", "rows", "ranges", "bands", "items"]);
  demand(Array.isArray(rawSegments) && rawSegments.length <= BELT_SEGMENT_LIMIT,
    "belt_segments", 0, 0, "安全带表需要零到五百一十二个逐段记录");
  let grid = 12;
  if (registry) {
    const venueRecord = registry.findVenue(venue);
    demand(venueRecord, "belt_venue", 0, 0, "安全带表的场地未在场次登记中出现：" + venue);
    grid = venueRecord!.lines;
    demand(registry.findFilm(film), "belt_film", 0, 0, "安全带表的影片未在登记中出现：" + film);
  }
  const segments = (rawSegments as unknown[]).map((raw, index) => segment(raw, grid, index));
  segments.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : Number(a.id > b.id)));
  for (let i = 1; i < segments.length; i++) {
    const previous = segments[i - 1];
    const current = segments[i];
    demand(previous.end <= current.start, "belt_overlap", i, 0,
      "安全带表段落时间重叠：" + previous.id + " 与 " + current.id);
    demand(previous.id !== current.id, "belt_duplicate", i, 0, "安全带表段落编号重复：" + current.id);
  }
  const table: BeltTable = { schema: BELT_SCHEMA, id: tableId, film, venue, version, segments,
    digest: "" };
  table.digest = canonicalDigest(table);
  return table;
}

/** 读取并解析表带文件（路径由 CLI/调用方提供）。 */
export async function loadBeltFile(path: string, registry?: Registry): Promise<BeltTable> {
  const { readConfig } = await import("./assets.js");
  return readBelt(await readConfig(path, 1024 * 1024), registry);
}

/** 起点 s 开始的 N 行块是否避开 occupied。 */
export function blockFree(start: number, rows: number, occupied: readonly number[]): boolean {
  const taken = new Set(occupied);
  for (let line = start; line < start + rows; line++) if (taken.has(line)) return false;
  return true;
}

function feasibleStarts(rows: number, grid: number, occupied: readonly number[]): number[] {
  const result: number[] = [];
  for (let start = 1; start + rows - 1 <= grid; start++) {
    if (blockFree(start, rows, occupied)) result.push(start);
  }
  return result;
}

function conflictsOf(start: number, rows: number, occupied: readonly number[]): number[] {
  const taken = new Set(occupied);
  const hit: number[] = [];
  for (let line = start; line < start + rows; line++) if (taken.has(line)) hit.push(line);
  return hit;
}

function nearestChoice(preferred: number, candidates: number[]): number {
  return [...candidates].sort((a, b) =>
    Math.abs(a - preferred) - Math.abs(b - preferred) || a - b)[0]!;
}

function coverageGaps(filmStart: number, filmEnd: number, touched: BeltSegment[]): TimeGap[] {
  const gaps: TimeGap[] = [];
  let at = filmStart;
  for (const seg of touched) {
    const from = Math.max(seg.start, filmStart);
    const to = Math.min(seg.end, filmEnd);
    if (from > at) gaps.push({ from: at, to: from });
    if (to > at) at = to;
  }
  if (at < filmEnd) gaps.push({ from: at, to: filmEnd });
  return gaps;
}

function boundariesCrossed(filmStart: number, filmEnd: number, touched: BeltSegment[]): Relocation["boundaries"] {
  const result: Relocation["boundaries"] = [];
  for (let i = 0; i < touched.length; i++) {
    const seg = touched[i];
    if (seg.start > filmStart && seg.start < filmEnd) {
      const before = touched[i - 1]?.id ?? seg.id;
      result.push({ at: seg.start, before, after: seg.id });
    }
  }
  return result;
}

interface PieceInput {
  row: ScreenCue;
  venue: Venue;
  showStart: number;
  table: BeltTable | null;
}

function resolvePiece({ row, venue, showStart, table }: PieceInput): CuePlacement {
  const cue = row.cue;
  const grid = venue.lines;
  const rows = cue.rows.length;
  const filmStart = row.start - showStart;
  const filmEnd = row.end - showStart;
  const preferredLine = cue.line ?? grid - rows + 1;
  const characters = cue.rows.reduce((sum, line) => sum + measureWidth(line.text), 0);
  const duration = Math.max(0, row.end - row.start);
  const requiredMs = Math.ceil(characters * 1000 / venue.speed);
  const readability: Readability = {
    rows, characters, duration, speed: venue.speed, requiredMs,
    ok: characters * 1000 <= venue.speed * duration,
  };
  const base = {
    key: cue.id + "@" + row.start, cue: cue.id, start: row.start, end: row.end,
    filmStart, filmEnd, rows, align: cue.align, authoredLine: cue.line,
    preferredLine, readability,
  };

  if (!table) {
    return { ...base, line: preferredLine, decision: "keep", kept: true, reason: "clear",
      coverage: "none", gaps: [{ from: filmStart, to: filmEnd }], segments: [], sources: [],
      relocation: null };
  }

  const touched = table.segments.filter(seg => seg.start < filmEnd && filmStart < seg.end)
    .sort((a, b) => a.start - b.start);
  const gaps = coverageGaps(filmStart, filmEnd, touched);
  const coverage: CoverageState = gaps.length === 0 ? "full"
    : touched.length === 0 ? "none" : "partial";

  const segmentFits: SegmentFit[] = touched.map(seg => {
    const feasible = feasibleStarts(rows, grid, seg.occupied);
    return {
      id: seg.id, start: seg.start, end: seg.end, occupied: [...seg.occupied], feasible,
      preferredFits: preferredLine + rows - 1 <= grid && blockFree(preferredLine, rows, seg.occupied),
      chosenFits: false,
      preferredConflicts: preferredLine + rows - 1 <= grid
        ? conflictsOf(preferredLine, rows, seg.occupied) : [],
      chosenConflicts: [], topFree: edgeFree(seg.occupied, grid).top,
      bottomFree: edgeFree(seg.occupied, grid).bottom, note: seg.note,
    };
  });

  // 行数本身超过网格：任何段都不可能合规。
  if (rows > grid || preferredLine < 1 || preferredLine + rows - 1 > grid) {
    for (const fit of segmentFits) fit.chosenFits = false;
    return { ...base, line: null, decision: "blocked", kept: false, reason: "too_many_rows",
      coverage, gaps, segments: segmentFits, sources: touched.map(seg => seg.id), relocation: null };
  }

  // 整条字幕只允许一个落位，可行起点是各相交段可行集合的交集。
  const unionOccupied = [...new Set(touched.flatMap(seg => seg.occupied))].sort((a, b) => a - b);
  const common = feasibleStarts(rows, grid, unionOccupied);
  const preferredFits = common.includes(preferredLine);

  let line: number | null;
  let decision: BeltDecision;
  let reason: CuePlacement["reason"];
  let relocation: Relocation | null = null;

  if (preferredFits) {
    line = preferredLine;
    decision = "keep";
    reason = touched.some(seg => seg.occupied.length) ? "picture_occupied" : "clear";
  } else if (common.length > 0) {
    line = nearestChoice(preferredLine, common);
    decision = "relocate";
    reason = "picture_occupied";
    relocation = {
      from: preferredLine, to: line, distance: Math.abs(line - preferredLine),
      segments: touched.filter(seg => !blockFree(preferredLine, rows, seg.occupied)).map(seg => seg.id),
      boundaries: boundariesCrossed(filmStart, filmEnd, touched),
      effectiveAt: filmStart,
    };
  } else {
    line = null;
    decision = "blocked";
    const emptySegment = segmentFits.find(fit => fit.feasible.length === 0);
    reason = emptySegment ? "segment_full" : "crossing_incompatible";
  }

  for (const fit of segmentFits) {
    if (line !== null) {
      fit.chosenFits = blockFree(line, rows, fit.occupied);
      fit.chosenConflicts = conflictsOf(line, rows, fit.occupied);
    }
  }

  return { ...base, line, decision, kept: decision === "keep", reason, coverage, gaps,
    segments: segmentFits, sources: touched.map(seg => seg.id), relocation };
}

/**
 * 依据安全带表为一场已排期场次的全部可见片段计算实际落位。
 * table 为 null 时只回算字幕当前的默认/登记位置，不产生交付保证。
 */
export function beltPlan(registry: Registry, plan: Schedule, table: BeltTable | null): BeltPlan {
  if (table) {
    demand(table.film === plan.film.id && table.venue === plan.venue.id, "belt_match", 0, 0,
      "安全带表属于其他影片或场地，不能用于本场");
  }
  const placements = plan.active.map(row =>
    resolvePiece({ row, venue: plan.venue, showStart: plan.show.start, table }));

  const violations: BeltViolation[] = [];
  for (const placement of placements) {
    if (table && placement.gaps.length > 0) {
      violations.push({
        code: "belt_incomplete", id: placement.cue, key: placement.key,
        start: placement.start, end: placement.end, filmStart: placement.filmStart,
        filmEnd: placement.filmEnd, segments: placement.sources, gaps: placement.gaps,
        message: "字幕 " + placement.cue + " 的显示区间有未被安全带表覆盖的段落，无法保证画面避让",
      });
    }
    if (placement.decision === "blocked") {
      const offending = placement.segments
        .filter(fit => fit.feasible.length === 0 || !fit.preferredFits && placement.reason === "crossing_incompatible")
        .map(fit => fit.id);
      violations.push({
        code: "belt_no_position", id: placement.cue, key: placement.key,
        start: placement.start, end: placement.end, filmStart: placement.filmStart,
        filmEnd: placement.filmEnd,
        segments: offending.length ? offending : placement.sources, reason: placement.reason,
        message: blockedMessage(placement, plan.venue.lines),
      });
    }
  }
  violations.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : Number(a.id > b.id)));

  const counts = {
    keep: placements.filter(p => p.decision === "keep").length,
    relocate: placements.filter(p => p.decision === "relocate").length,
    blocked: placements.filter(p => p.decision === "blocked").length,
    covered: placements.filter(p => p.coverage === "full").length,
    uncovered: placements.filter(p => p.coverage !== "full").length,
  };
  const complete = table !== null && placements.every(p => p.gaps.length === 0);
  const ready = complete && placements.every(p => p.decision !== "blocked");
  return {
    table, digest: table?.digest ?? null, show: plan.show.id, film: plan.film.id,
    venue: plan.venue.id, venueLines: plan.venue.lines, complete, ready,
    placements, violations, counts,
  };
}

export function blockedMessage(placement: CuePlacement, grid: number): string {
  if (placement.reason === "too_many_rows") {
    return "字幕 " + placement.cue + " 有 " + placement.rows + " 行，超过场地网格 " + grid + " 行";
  }
  if (placement.reason === "segment_full") {
    const fit = placement.segments.find(item => item.feasible.length === 0);
    return "字幕 " + placement.cue + " 在表带段 " + (fit?.id ?? "?") +
      " 内没有任何连续空闲行，该段确实无合规位置";
  }
  return "字幕 " + placement.cue + " 跨越的表带段要求互不相容的行位，整条话无法保持单一合规落位";
}

/** 交付闸门：有明确表带约束时必须完整覆盖且每条字幕都有合规落位。 */
export function assertBeltReady(belt: BeltPlan | null | undefined): asserts belt is BeltPlan {
  if (!belt) return;
  demand(belt.table !== null, "belt_missing", 0, 0, "安全带表内容为空，不能出具画面避让保证");
  demand(belt.complete, "belt_incomplete", 0, 0,
    "安全带表未覆盖全部字幕显示区间：" + belt.violations.filter(v => v.code === "belt_incomplete")
      .map(v => v.key).join("、"));
  demand(belt.ready, "belt_placement", 0, 0,
    "存在无合规落位的字幕：" + belt.violations.filter(v => v.code === "belt_no_position")
      .map(v => v.key).join("、"));
}

/** 供其他模块按输出片段键取落位。 */
export function placementIndex(belt: BeltPlan | null | undefined): Map<string, CuePlacement> {
  const index = new Map<string, CuePlacement>();
  for (const placement of belt?.placements ?? []) index.set(placement.key, placement);
  return index;
}

// 名称别名，便于不同调用约定复用同一套核对实现。
export const readBeltTable = readBelt;
export const parseBelt = readBelt;
export const parseBeltTable = readBelt;
export const readBeltDocument = readBelt;
export const loadBeltTable = readBelt;
export const planBelt = beltPlan;
export const beltReport = beltPlan;
export const resolvePlacements = beltPlan;
export const evaluateBelt = beltPlan;
export const checkBeltPlan = beltPlan;
export const buildBeltPlan = beltPlan;
export const resolveBeltPlan = beltPlan;
export const placementPlan = beltPlan;
export const layoutPlan = beltPlan;
export const safeAreaPlan = beltPlan;
export const placeCues = beltPlan;
