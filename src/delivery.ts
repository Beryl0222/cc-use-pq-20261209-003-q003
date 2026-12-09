import { basename,dirname,join } from "node:path";
import { randomUUID,createHash } from "node:crypto";
import { link,open,unlink } from "node:fs/promises";
import { demand } from "./line.js";
import { quality } from "./quality.js";
import { assertBeltReady, placementIndex, type BeltPlan } from "./belt.js";
import { type Schedule } from "./schedule.js";
import type { Registry } from "./registry.js";
import type { Track } from "./assets.js";
import { clock } from "./vtt.js";

function sha(value:Uint8Array|string) {
  return createHash("sha256").update(value).digest("hex");
}

function text(value:string) {
  return value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll("\u00a0","&nbsp;").replaceAll("\u200e","&lrm;").replaceAll("\u200f","&rlm;");
}

export interface ChosenPlacement {
  line: number;
  preferredLine: number;
  authoredLine: number | null;
  decision: "keep" | "relocate" | "blocked";
  kept: boolean;
  reason: string;
  crossings: number;
  relocation: { from: number; to: number; segments: string[] } | null;
}

export interface ChosenBelt {
  table: string;
  digest: string | null;
  segments: string[];
}

export interface ChosenEntry {
  id: string;
  from: number;
  to: number;
  cue: string;
  source: { from: number; to: number };
  status: string;
  placement?: ChosenPlacement;
  belt?: ChosenBelt;
}

export interface DeliveryProof {
  schema: number;
  show: string;
  film: string;
  language: string;
  version: string;
  assets: string;
  registry: string;
  content: string;
  count: number;
  chosen: ChosenEntry[];
  belt?: { id: string; version: string; film: string; venue: string; digest: string | null };
  seal: string;
}

export function delivery(registry:Registry,track:Track,plan:Schedule,belt?:BeltPlan|null) {
  demand(track.completed,"incomplete",0,0,"材料未读完整，不能出具放映包");
  const review=quality(plan);
  demand(review.ready,"quality",0,0,"该场次仍有字幕待复核");
  // 有明确画面约束（安全带表）时，覆盖与落位同样是出包硬条件。
  assertBeltReady(belt);
  const placements=placementIndex(belt);
  const chosen:ChosenEntry[]=[];
  const blocks=["WEBVTT",""];
  for(const [index,row] of plan.active.entries()){
    const identity="s"+String(index+1).padStart(5,"0");
    const localStart=row.start-plan.show.start;
    const localEnd=row.end-plan.show.start;
    const placement=placements.get(row.id+"@"+row.start);
    // 无表带时沿用原件登记：line 为 null 表示字幕机默认底边，序列化时省略 line。
    // 有表带且通过 assertBeltReady 后，每个片段都有非空实际落位。
    const resolvedLine=placement?placement.line:row.cue.line;
    const settings=" align:"+row.cue.align+(resolvedLine!==null?" line:"+resolvedLine:"");
    blocks.push(identity,clock(localStart)+" --> "+clock(localEnd)+settings,...row.cue.rows.map(r=>text(r.text)),"");
    const entry:ChosenEntry={id:identity,from:localStart,to:localEnd,cue:row.id,source:row.cue.original,status:row.status};
    if(placement&&belt?.table){
      entry.placement={
        line:placement.line as number,preferredLine:placement.preferredLine,
        authoredLine:placement.authoredLine,decision:placement.decision,kept:placement.kept,
        reason:placement.reason,crossings:placement.relocation?.boundaries.length??0,
        relocation:placement.relocation?{from:placement.relocation.from,to:placement.relocation.to,
          segments:placement.relocation.segments}:null,
      };
      entry.belt={table:belt.table.id,digest:belt.digest,segments:placement.sources};
    }
    chosen.push(entry);
  }
  const output=blocks.join("\n")+"\n";
  const proofBase={schema:1,show:plan.show.id,film:track.film,language:track.language,version:track.version,
    assets:track.digest,registry:registry.digest,content:sha(output),count:chosen.length,chosen,
    ...(belt?.table?{belt:{id:belt.table.id,version:belt.table.version,film:belt.table.film,
      venue:belt.table.venue,digest:belt.digest}}:{}),
  };
  const proof:DeliveryProof={...proofBase,seal:sha(JSON.stringify(proofBase))};
  return {output,proof};
}

export function verifyDeliverable(draft:ReturnType<typeof delivery>,content:string,proof:unknown) {
  demand(content===draft.output,"delivery_content",0,0,"上传的放映材料与复算不符");
  demand(JSON.stringify(proof)===JSON.stringify(draft.proof),"delivery_proof",0,0,"放映回执与原登记不符");
  return {verified:true,show:draft.proof.show,seal:draft.proof.seal,count:draft.proof.count};
}

export async function writeResult(path:string,content:string):Promise<void> {
  const parent=dirname(path);
  const target=join(parent,"."+basename(path)+"-"+randomUUID()+".tmp");
  const file=await open(target,"wx",0o600);
  try {
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(target,path);
    } catch(error) {
      demand((error as NodeJS.ErrnoException).code!=="EEXIST","output_exists",0,0,"请使用未存在的输出路径");
      throw error;
    }
    const folder=await open(parent,"r");
    try {await folder.sync();} finally {await folder.close();}
  } finally {
    await unlink(target);
  }
}
