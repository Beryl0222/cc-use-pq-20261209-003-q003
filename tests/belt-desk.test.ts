import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { MaterialError } from "../src/line.js";
import { schedule } from "../src/schedule.js";
import { readBelt,beltPlan,assertBeltReady } from "../src/belt.js";
import { delivery,verifyDeliverable,writeResult } from "../src/delivery.js";
import { loadTrack } from "../src/assets.js";
import { sample,temp,store,track,cue,vtt } from "./support.js";

const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
const denied=(...args:string[])=>spawnSync(process.execPath,[cli,...args],{encoding:"utf8"});

function table(over:Record<string,unknown>={}):unknown{
  return {schema:1,id:"belt-test",film:"River",venue:"village",version:"v1",segments:[],...over};
}
const scenarioSegments=[
  {id:"v-open",start:0,end:4500,occupied:[]},
  {id:"v-name-a",start:4500,end:7000,occupied:[3]},
  {id:"v-pause-strip",start:7000,end:12000,occupied:[2,3]},
  {id:"v-road-clear",start:12000,end:15000,occupied:[]},
  {id:"v-road-name",start:15000,end:20000,occupied:[3]},
];

test("安全带表逐段核对占用行；跨越变化的 Road 取交集并保留逐段出处",async()=>{
  const {registry,draft}=await sample();
  await temp(async folder=>{
    const parsed=await track(folder,draft.vtt);
    const belt=readBelt(table({segments:scenarioSegments}),registry);
    const plan=schedule(registry,"First",parsed);
    const report=beltPlan(registry,plan,belt);
    assert.equal(report.complete,true);
    assert.equal(report.ready,true);
    assert.deepEqual(report.counts,{keep:1,relocate:3,blocked:0,covered:4,uncovered:0});
    const lines=report.placements.map(p=>[p.cue,p.key.split("@")[1],p.line,p.decision]);
    assert.deepEqual(lines,[
      ["Opening","101000",1,"keep"],
      ["Lantern","105000",2,"relocate"],
      ["Lantern","108000",1,"relocate"],
      ["Road","113000",2,"relocate"],
    ]);
    const road=report.placements[3];
    assert.equal(road.coverage,"full");
    assert.deepEqual(road.sources,["v-road-clear","v-road-name"]);
    assert.equal(road.relocation?.from,3);
    assert.equal(road.relocation?.to,2);
    assert.deepEqual(road.relocation?.boundaries,[{at:15000,before:"v-road-clear",after:"v-road-name"}]);
    assert.deepEqual(road.segments.map(f=>[f.id,f.preferredFits,f.chosenFits,f.preferredConflicts]),[
      ["v-road-clear",true,true,[]],
      ["v-road-name",false,true,[3]],
    ]);
    const opening=report.placements[0];
    assert.equal(opening.kept,true);
    assert.deepEqual(opening.segments[0].preferredConflicts,[]);
    assert.ok(opening.readability.ok);
    // 表带重排不改变摘要与最终落位。
    const reordered=readBelt(table({id:"belt-test",segments:[...scenarioSegments].reverse()}),registry);
    assert.equal(reordered.digest,belt.digest);
    const again=beltPlan(registry,plan,reordered);
    assert.deepEqual(again.placements.map(p=>[p.key,p.line,p.decision]),
      report.placements.map(p=>[p.key,p.line,p.decision]));
  });
});

test("原位置在所有相交段都合规时保持原位，并给出每段无碰撞证据",async()=>{
  const {registry}=await sample();
  await temp(async folder=>{
    const data="WEBVTT\n\n"+cue("Keep","00:01.000","00:06.000","一句话");
    const parsed=await track(folder,data);
    const plan=schedule(registry,"First",parsed);
    const belt=readBelt(table({segments:[
      {id:"top-a",start:0,end:3000,occupied:[1]},
      {id:"top-b",start:3000,end:8000,occupied:[2]},
    ]}),registry);
    const report=beltPlan(registry,plan,belt);
    const only=report.placements[0];
    assert.equal(only.preferredLine,3); // 单行字幕缺省落底边第 3 行
    assert.equal(only.line,3);
    assert.equal(only.decision,"keep");
    assert.equal(only.kept,true);
    assert.equal(only.reason,"picture_occupied");
    assert.deepEqual(only.relocation,null);
    assert.deepEqual(only.segments.every(f=>f.preferredFits&&f.chosenFits&&f.preferredConflicts.length===0),true);
    assert.deepEqual(only.relocation??null,null);
    assert.equal(only.segments.length,2); // 字幕 1000-6000 跨越 3000 边界
  });
});

test("整段无空闲行或跨段互不相容时判 blocked，并指出具体段",async()=>{
  const {registry,draft}=await sample();
  await temp(async folder=>{
    const parsed=await track(folder,draft.vtt);
    const first=schedule(registry,"First",parsed);
    // First 的普通质量规则通过；把 Road 所在段的三行全部占满。
    const blockRoad=readBelt(table({segments:[
      {id:"a",start:0,end:5000,occupied:[]},
      {id:"b",start:5000,end:10000,occupied:[3]},
      {id:"c",start:10000,end:13000,occupied:[]},
      {id:"d",start:13000,end:17000,occupied:[1,2,3]},
      {id:"e",start:17000,end:20000,occupied:[]},
    ]}),registry);
    const report=beltPlan(registry,first,blockRoad);
    assert.equal(report.ready,false);
    const blocked=report.violations.find(v=>v.code==="belt_no_position");
    assert.ok(blocked);
    assert.equal(blocked?.id,"Road");
    assert.deepEqual(blocked?.segments,["d"]);
    assert.throws(()=>assertBeltReady(report),(e:unknown)=>e instanceof MaterialError&&e.code==="belt_placement");
    assert.throws(()=>delivery(registry,parsed,first,report),/无合规落位/);
    // 学校场地网格只有 1 行，地名条占用该行。
    const second=schedule(registry,"Second",parsed);
    const school=readBelt(table({venue:"school",id:"school-belt",segments:[
      {id:"school-name",start:0,end:20000,occupied:[1]},
    ]}),registry);
    const schoolReport=beltPlan(registry,second,school);
    assert.equal(schoolReport.complete,true);
    assert.equal(schoolReport.ready,false);
    assert.deepEqual(schoolReport.placements.map(p=>[p.cue,p.line,p.reason]),[
      ["Opening",null,"too_many_rows"],
      ["Lantern",null,"segment_full"],
      ["Road",null,"segment_full"],
    ]);
    assert.ok(schoolReport.violations.some(v=>v.message.includes("school-name")));
    // 同一份学校表带不能用于村场 First：影片/场地归属不符。
    assert.throws(()=>beltPlan(registry,first,school),
      (e:unknown)=>e instanceof MaterialError&&e.code==="belt_match");
  });
});

test("表晚到或缺段时仍回算当前原字幕；不完整表带不能支撑带表交付",async()=>{
  const {registry,draft}=await sample();
  await temp(async folder=>{
    const parsed=await track(folder,draft.vtt);
    const plan=schedule(registry,"First",parsed);
    const without=beltPlan(registry,plan,null);
    assert.equal(without.table,null);
    assert.equal(without.complete,false);
    assert.deepEqual(without.placements.map(p=>p.line),[1,3,3,3]);
    assert.equal(without.placements.every(p=>p.decision==="keep"),true);
    // 无表带的旧交付路径与回执保持原行为。
    const legacy=delivery(registry,parsed,plan);
    assert.equal("belt" in legacy.proof,false);
    assert.equal(legacy.output.includes("align:center\n"),true);
    assert.equal(verifyDeliverable(legacy,legacy.output,legacy.proof).verified,true);
    // 只有首段的不完整表：报告照常给出缺口，交付被拒。
    const partial=readBelt(table({segments:[{id:"only",start:0,end:4500,occupied:[]}]}),registry);
    const report=beltPlan(registry,plan,partial);
    assert.equal(report.complete,false);
    assert.deepEqual(report.violations.filter(v=>v.code==="belt_incomplete").map(v=>v.id),
      ["Lantern","Lantern","Road"]);
    assert.throws(()=>delivery(registry,parsed,plan,report),(e:unknown)=>
      e instanceof MaterialError&&e.code==="belt_incomplete");
  });
});

test("带表放映包写出实际行位与出处，旧包可用当时表带原样核回",async()=>{
  const {registry,draft}=await sample();
  await temp(async folder=>{
    const vttPath=await store(folder,"show.vtt",draft.vtt);
    const parsed=await loadTrack(vttPath,draft.asset,1);
    const belt=readBelt(table({segments:scenarioSegments}),registry);
    const plan=schedule(registry,"First",parsed);
    const report=beltPlan(registry,plan,belt);
    const pack=delivery(registry,parsed,plan,report);
    const reparsed=vtt(pack.output,1);
    assert.equal(reparsed.cues.length,4);
    assert.deepEqual(reparsed.cues.map(c=>c.line),[1,2,1,2]);
    assert.deepEqual(reparsed.cues[1].rows.map(r=>r.text),["ចង្កៀង小灯"]);
    assert.equal(pack.proof.belt?.digest,belt.digest);
    assert.deepEqual(pack.proof.chosen.map(c=>c.placement?.line),[1,2,1,2]);
    assert.deepEqual(pack.proof.chosen[3].belt?.segments,["v-road-clear","v-road-name"]);
    assert.equal(verifyDeliverable(pack,pack.output,pack.proof).verified,true);
    // 落盘的交付包：之后用同一份当时表带复算仍一致。
    const pkgPath=join(folder,"delivery.json");
    await writeResult(pkgPath,JSON.stringify(pack,null,2)+"\n");
    const saved=JSON.parse(await readFile(pkgPath,"utf8")) as {output:string;proof:typeof pack.proof};
    const rebuilt=delivery(registry,parsed,plan,beltPlan(registry,plan,readBelt(JSON.parse(JSON.stringify(belt)),registry)));
    assert.equal(verifyDeliverable(rebuilt,saved.output,saved.proof).verified,true);
    // 换成后来的不同画面限制，旧包不能被新表带核回。
    const changed=readBelt(table({segments:scenarioSegments.map(s=>s.id==="v-road-name"?{...s,occupied:[2,3]}:s)}),registry);
    const changedPack=delivery(registry,parsed,plan,beltPlan(registry,plan,changed));
    assert.throws(()=>verifyDeliverable(changedPack,saved.output,saved.proof),/复算不符|登记不符/);
  });
});

test("读取切块位置和表带切段位置都不改变最终可用行",async()=>{
  const {registry,draft}=await sample();
  await temp(async folder=>{
    const path=await store(folder,"show.vtt",draft.vtt);
    const belt=readBelt(table({segments:scenarioSegments}),registry);
    const signature=async(width:number)=>{
      const parsed=await loadTrack(path,draft.asset,width);
      const plan=schedule(registry,"First",parsed);
      const report=beltPlan(registry,plan,belt);
      return report.placements.map(p=>[p.key,p.line,p.decision,p.preferredLine].join(":"));
    };
    const s1=await signature(1);
    const s7=await signature(7);
    const s4096=await signature(4096);
    assert.deepEqual(s1,s7);
    assert.deepEqual(s1,s4096);
    // 把 v-road-name 从任意切点拆成相邻两段，最终行位不变。
    const split=table({segments:scenarioSegments.flatMap(s=>{
      if(s.id!=="v-road-name") return [s];
      return [
        {id:"v-road-name-a",start:s.start,end:16250,occupied:s.occupied},
        {id:"v-road-name-b",start:16250,end:s.end,occupied:s.occupied},
      ];
    })});
    const splitReport=beltPlan(registry,schedule(registry,"First",await loadTrack(path,draft.asset,1)),readBelt(split,registry));
    assert.deepEqual(splitReport.placements.map(p=>[p.key,p.line,p.decision,p.preferredLine].join(":")),s1);
  });
});

test("表带登记拒绝重叠、越界行号、重复段号和不一致的容量声明",async()=>{
  const {registry}=await sample();
  const bad:Array<[unknown,string]>=[
    [table({segments:[{id:"a",start:0,end:10000,occupied:[]},{id:"b",start:9000,end:12000,occupied:[1]}]}),"belt_overlap"],
    [table({venue:"school",id:"s",segments:[{id:"a",start:0,end:1000,occupied:[2]}]}),"belt_occupied"],
    [table({segments:[{id:"a",start:0,end:1000,occupied:[1],top:9}]}),"belt_capacity"],
    [table({segments:[{id:"a",start:0,end:1000,occupied:[]},{id:"a",start:1000,end:2000,occupied:[]}]}),"belt_duplicate"],
    [table({schema:9,segments:[]}),"belt_schema"],
    [table({film:"Ghost",venue:"school",segments:[{id:"a",start:0,end:14000,occupied:[]}]}),"belt_film"],
    [table({film:"River",venue:"nowhere",segments:[{id:"a",start:0,end:1000,occupied:[]}]}),"belt_venue"],
  ];
  for(const [value,code] of bad){
    assert.throws(()=>readBelt(value,registry),(e:unknown)=>e instanceof MaterialError&&e.code===code,"期望 "+code);
  }
});

test("CLI belt/deliver/verify 全链路写出实际落位，缺表带核回被拒",async()=>{
  const {draft}=await sample();
  await temp(async folder=>{
    const subtitle=join(folder,"show.vtt");
    await writeFile(subtitle,draft.vtt);
    const trackPath=await store(folder,"track.json",JSON.stringify(draft.asset));
    const beltPath=join(folder,"belt.json");
    await writeFile(beltPath,JSON.stringify(table({id:"cli-belt",segments:scenarioSegments}),null,2));
    const assets=["--file",subtitle,"--track",trackPath,"--registry","samples/registry.json"];
    const report=run("belt",...assets,"--show","First","--belt",beltPath,"--chunk","1");
    assert.equal(report.ready,true);
    assert.deepEqual(report.placements.map((p:{line:number|null})=>p.line),[1,2,1,2]);
    // 别名命令与别名选项同样可用。
    const alias=run("place",...assets,"--show","First","--scene",beltPath);
    assert.equal(alias.ready,true);
    const pkg=join(folder,"delivery.json");
    const deliveryReport=run("deliver",...assets,"--show","First","--belt",beltPath,"--output",pkg);
    assert.equal(deliveryReport.proof.belt.digest,report.digest);
    const saved=JSON.parse(await readFile(pkg,"utf8"));
    assert.deepEqual(saved.proof.chosen.map((c:{placement?:{line:number}})=>c.placement?.line),[1,2,1,2]);
    const verified=run("verify",...assets,"--show","First","--delivery",pkg,"--belt",beltPath);
    assert.equal(verified.verified,true);
    const missing=denied("verify",...assets,"--show","First","--delivery",pkg);
    assert.equal(missing.status,2);
    assert.equal(JSON.parse(missing.stderr).code,"belt_required");
    const badBelt=join(folder,"bad.json");
    await writeFile(badBelt,JSON.stringify(table({id:"cli-belt",segments:scenarioSegments.map(s=>s.id==="v-road-name"?{...s,occupied:[2,3]}:s)})),);
    const tampered=denied("verify",...assets,"--show","First","--delivery",pkg,"--belt",badBelt);
    assert.equal(tampered.status,2);
    assert.equal(JSON.parse(tampered.stderr).code,"delivery_content");
  });
});
