import assert from 'node:assert/strict';
import test from 'node:test';
import { createCassette, openCassette } from '../src/wire/cassette.js';
import { encodeSeries, decodeSeries, MAX_PRECISION } from '../src/wire/curve.js';
import { makeLegacy, readLegacy, readManifest, projectFrame } from '../src/wire/legacy.js';
import { legacyImpact, encodeImpact, readImpact, verifyImpact } from '../src/review/legacy-impact.js';
import { readPlan } from '../src/review/plan.js';
import { intake } from '../src/review/intake.js';
import { packet, plan, standard } from '../examples/material.js';

function fine(specimen:string,phase:'loading'|'unloading',points:{distance:number;force:number|null}[]) {
  return {specimen,apparatus:'gauge-a',phase,cycle:1,points};
}

test('precision curves round trip their exact measurements in both representations',()=>{
  const precise=fine('bag-one','loading',[
    {distance:0.001,force:0.5},{distance:10.005,force:52.34},{distance:10.49,force:52.9},
    {distance:20.000,force:74.7}]);
  for (const form of ['words','steps'] as const) {
    const wire=encodeSeries({...precise,form});
    const decoded=decodeSeries(wire);
    assert.equal(decoded.distancePrecision,3);
    assert.equal(decoded.forcePrecision,2);
    assert.deepEqual(decoded.points,precise.points);
    assert.equal(decoded.form,form);
    assert.equal(decodeSeries(Buffer.from(wire)).points[2]?.force,52.9);
  }
  const zero=decodeSeries(encodeSeries(fine('bag-one','loading',[{distance:0,force:0},{distance:1,force:1}])));
  assert.equal(zero.distancePrecision,0);
  assert.equal(zero.forcePrecision,0);
  assert.deepEqual(zero.points,[{distance:0,force:0},{distance:1,force:1}]);
});

test('declared precision is strict and cannot silently drop finer measurements',()=>{
  const over=fine('bag-one','loading',[{distance:0,force:0},{distance:1,force:1}]);
  assert.throws(()=>encodeSeries({...over,distancePrecision:9}),/decimal places/);
  assert.throws(()=>encodeSeries({...over,forcePrecision:7}),/decimal places/);
  assert.throws(()=>encodeSeries({...fine('bag-one','loading',[{distance:0,force:1.234}]),forcePrecision:2}),/finer/);
  assert.throws(()=>encodeSeries({...fine('bag-one','loading',[{distance:0.0001,force:1}]),distancePrecision:2}),/finer/);
  assert.equal(MAX_PRECISION,4);
});

test('old analyser receives the source curves in order with a load error under one unit',()=>{
  const frames=[
    fine('bag-one','loading',[{distance:0,force:25},{distance:10.005,force:52.4},
      {distance:10.49,force:53.1},{distance:20,force:75}]),
    fine('bag-one','unloading',[{distance:20,force:64},{distance:10.001,force:44.49},{distance:0,force:16}]),
  ];
  const source=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:40,frames});
  const before=openCassette(source);
  const exported=makeLegacy(source,41);
  const legacy=openCassette(exported.output);
  assert.equal(legacy.frames.length,2);
  assert.deepEqual(legacy.frames.map(f=>[f.phase,f.cycle,f.points.length]),[['loading',1,3],['unloading',1,3]]);
  assert.deepEqual(legacy.frames[0]?.points,[{distance:0,force:25},{distance:10,force:52},{distance:20,force:75}]);
  assert.equal(exported.frames[0]?.omitted,1);
  assert.equal(exported.frames[0]?.maxForceDeviation,0.4);
  assert.ok(exported.frames.every(f=>f.maxForceDeviation<=1));
  const proof=readLegacy(exported.manifest,source,exported.output);
  assert.equal(proof.frames[0]?.readings[1]?.exact.distance,10.005);
  assert.equal(proof.frames[0]?.readings[1]?.exact.force,52.4);
  assert.equal(proof.frames[0]?.readings[1]?.old?.force,52);
  assert.equal(proof.frames[0]?.readings[2]?.old,null);
  assert.deepEqual(proof.paused.map(p=>[p.from,p.to,p.fromIndex,p.toIndex]),[[10.005,10.49,1,2]]);
  assert.ok(before.frames.every((f,i)=>f.content===openCassette(source).frames[i]?.content));
});

test('a fine curve collapses two positions into one old slot and pauses that span',()=>{
  const frames=[fine('bag-one','loading',[{distance:0,force:25},{distance:10.005,force:52.4},
    {distance:10.49,force:53.1},{distance:20,force:75}])];
  const source=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:42,frames});
  const decoded=openCassette(source).frames[0]!;
  const projection=projectFrame(decoded);
  assert.equal(projection.kept,3);
  assert.equal(projection.omitted,1);
  assert.deepEqual(projection.paused,[{from:10005,to:10490,fromIndex:1,toIndex:2,reason:'collision'}]);
  assert.ok(projection.maxForceDeviation<=0.5);
  const impact=legacyImpact(readPlan(plan),
    intake(readPlan(plan),[packet(standard(),'reference',1),source]),'bag-one',1);
  assert.equal(impact.collisions,1);
  assert.deepEqual(impact.windows[0]?.collisions[0],{curve:'specimen',from:10.005,to:10.49,fromIndex:1,toIndex:2});
  assert.ok(encodeImpact(impact).length>0);
});

test('impact reports the subintervals where the old reading flips a tolerance decision',()=>{
  const tight=readPlan({...plan,limits:plan.limits.map(l=>({...l,tolerance:0}))});
  const frames=[
    fine('bag-one','loading',[{distance:0,force:20},{distance:10,force:50.49},{distance:20,force:70}]),
    fine('bag-one','unloading',[{distance:20,force:64},{distance:10,force:44},{distance:0,force:16}]),
  ];
  const source=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:43,frames});
  const impact=legacyImpact(tight,intake(tight,[packet(standard(),'reference',1),source]),'bag-one',1);
  assert.equal(impact.decisions,1);
  assert.deepEqual(impact.windows[0]?.decisions[0],{
    curve:'specimen',from:10,to:10,fromIndex:1,toIndex:1,
    exactDelta:0.49,projectedDelta:0,direction:'pass',
  });
  const loose=legacyImpact(readPlan(plan),intake(readPlan(plan),[packet(standard(),'reference',1),source]),'bag-one',1);
  assert.equal(loose.decisions,0,'a loose tolerance is unaffected');
});

test('manifest read-back refuses a changed source, output, or forged projection',()=>{
  const frames=[fine('bag-one','loading',[{distance:0,force:25},{distance:10.005,force:52.4},{distance:20,force:75}])];
  const source=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:44,frames});
  const exported=makeLegacy(source,45);
  assert.equal(readManifest(exported.manifest).maxForceDeviation<=1,true);
  const changedSource=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:46,
    frames:[frames[0]!]});
  assert.throws(()=>readLegacy(exported.manifest,changedSource,exported.output),/does not belong/);
  assert.throws(()=>readLegacy(exported.manifest,source,source),/does not belong/);
  const forged=Buffer.from(exported.manifest);
  forged[forged.length-1]=forged[forged.length-1]!^1;
  assert.throws(()=>readManifest(forged),/digest mismatch/);
  assert.throws(()=>makeLegacy(source,44),/distinct serial/);
});

test('source bytes stay untouched and projected old curves keep their declared identity',()=>{
  const frames=[
    fine('bag-one','loading',[{distance:0,force:0.5},{distance:5.005,force:20.25},{distance:10,force:40}]),
    fine('bag-one','unloading',[{distance:10,force:39.5},{distance:0,force:1.5}]),
  ];
  const source=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:47,frames});
  const digest=source.toString('hex').length;
  const exported=makeLegacy(source,48);
  const written=openCassette(exported.output);
  assert.equal(written.lab,plan.lab);
  assert.equal(written.lot,'specimen');
  assert.equal(written.serial,48);
  assert.deepEqual(written.frames.map(f=>f.apparatus),['gauge-a','gauge-a']);
  assert.equal(written.frames[0]?.points[0]?.force,1);
  assert.equal(written.frames[0]?.points[1]?.force,20);
  assert.equal(digest,source.toString('hex').length);
  assert.ok(source.equals(createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:47,frames})));

  // Unmeasured points are never invented by projection.
  const missing=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:49,
    frames:[fine('bag-one','loading',[{distance:0,force:10},{distance:5,force:null},{distance:10,force:30}])]});
  const projected=openCassette(makeLegacy(missing,50).output);
  assert.equal(projected.frames[0]?.points[1]?.force,null);
});

test('impact reports verify against the case and refuse a different one',()=>{
  const tight=readPlan({...plan,limits:plan.limits.map(l=>({...l,tolerance:0}))});
  const frames=[fine('bag-one','loading',[{distance:0,force:20},{distance:10,force:50.49},{distance:20,force:70}]),
    fine('bag-one','unloading',[{distance:20,force:64},{distance:10,force:44},{distance:0,force:16}])];
  const source=createCassette({lab:plan.lab,campaign:plan.campaign,lot:'specimen',serial:52,frames});
  const entries=[packet(standard(),'reference',1),source];
  const input=intake(tight,entries);
  const report=legacyImpact(tight,input,'bag-one',1);
  const bytes=encodeImpact(report);
  assert.deepEqual(readImpact(bytes),report);
  assert.deepEqual(verifyImpact(bytes,tight,input),report);
  const other=readPlan({...plan,revision:'edition-two'});
  assert.throws(()=>verifyImpact(bytes,other,intake(other,entries)),/cannot be reproduced/);
  const forged=Buffer.from(bytes);
  forged[forged.length-1]=forged[forged.length-1]!^1;
  assert.throws(()=>readImpact(forged),/digest mismatch/);
});
