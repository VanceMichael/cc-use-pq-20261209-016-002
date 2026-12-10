import { BadRecord, canonical, clean, hash, hashBytes, readJSON } from '../values.js';
import type { Intake, Resolved } from './intake.js';
import type { Located } from '../wire/cassette.js';
import type { Direction } from '../wire/curve.js';
import { projectFrame, type ProjectedFrame } from '../wire/legacy.js';
import { alignSeries, locate } from './grid.js';
import type { Limit, Plan } from './plan.js';

export const MAX_REPORT_BYTES=1024*1024;

export interface Collision {
  curve:'reference'|'specimen';
  from:number;
  to:number;
  fromIndex:number;
  toIndex:number;
}

export interface Decision {
  curve:'specimen';
  from:number;
  to:number;
  fromIndex:number;
  toIndex:number;
  exactDelta:number;
  projectedDelta:number;
  /** 'pass' when the old reading accepts where the exact curve fails. */
  direction:'pass'|'fail';
}

export interface WindowReport {
  phase:Direction;
  from:number;
  to:number;
  tolerance:number;
  reference:boolean;
  specimen:boolean;
  collisions:Collision[];
  decisions:Decision[];
  /** Positions with measured readings in both curves at which the comparison ran. */
  compared:{reference:number;specimen:number};
  maxForceDeviation:number;
}

export interface ImpactReport {
  format:string;
  version:number;
  plan:string;
  standard:string;
  specimen:string;
  cycle:number;
  entries:string;
  windows:WindowReport[];
  collisions:number;
  decisions:number;
}

interface Inside { frame:Located; projection:ProjectedFrame; exact:ReturnType<typeof alignSeries>; old:ReturnType<typeof alignSeries> }

function inside(plan:Plan,record:Resolved):Inside {
  const frame=record.frame;
  const projection=projectFrame(frame);
  const old:Located={...frame,points:projection.samples.filter(s=>s.oldDistance!==null)
    .map(s=>({distance:s.oldDistance!,force:s.oldForce}))};
  return {frame,projection,exact:alignSeries(plan,frame),old:alignSeries(plan,old)};
}

/** Merge into one subinterval only when the grid between two decision positions is contiguous. */
function noGapBetween(points:readonly number[],from:number,to:number,maxGap:number):boolean {
  return !points.some(p=>p>from&&p<to&&p-from>maxGap);
}

function paused(row:Inside,curve:'reference'|'specimen',scale:number,window:Limit):Collision[] {
  return row.projection.paused
    .filter(p=>p.from/scale<=window.to&&p.to/scale>=window.from)
    .map(p=>({curve,from:p.from/scale,to:p.to/scale,fromIndex:p.fromIndex,toIndex:p.toIndex}));
}

/**
 * Ask where a precise curve would change what the old analyser decides.
 *
 * Each resolved curve is projected onto the old integer lattice and compared
 * with its own precise readings at every position the regular window grid
 * visits.  A point is reported when two precise measurements collide on one
 * old position, or when the old reading turns a failing load difference into
 * a passing one (or the reverse) across the plan tolerance.  Adjacent decision
 * positions are merged into affected subintervals.
 */
export function legacyImpact(plan:Plan,input:Intake,specimen:string,cycle:number):ImpactReport {
  const windows:WindowReport[]=[];
  for (const limit of plan.limits) {
    const reference=input.get('reference',plan.standard,cycle,limit.phase);
    const trial=input.get('specimen',specimen,cycle,limit.phase);
    if (reference.kind!=='found'&&trial.kind!=='found') continue;
    const ref=reference.kind==='found'?inside(plan,reference.record):null;
    const spec=trial.kind==='found'?inside(plan,trial.record):null;
    const collisionsRow:Collision[]=[];
    if (ref) collisionsRow.push(...paused(ref,'reference',10**ref.frame.distancePrecision,limit));
    if (spec) collisionsRow.push(...paused(spec,'specimen',10**spec.frame.distancePrecision,limit));
    const positions=[...(ref?.exact??[]),...(spec?.exact??[])]
      .map(p=>p.distance).filter(d=>d>=limit.from&&d<=limit.to);
    const grid=[...new Set(positions)].sort((a,b)=>a-b);
    const decisions:Decision[]=[];
    let worst=0,measuredExact=0,measuredOld=0;
    const points:{distance:number;delta:{exact:number;old:number};index:{first:number;last:number}}[]=[];
    for (const distance of grid) {
      const exactA=ref?locate(ref.exact,distance,limit.maxGap):null;
      const exactB=spec?locate(spec.exact,distance,limit.maxGap):null;
      const oldA=ref?locate(ref.old,distance,limit.maxGap):null;
      const oldB=spec?locate(spec.old,distance,limit.maxGap):null;
      if (exactA&&oldA) {
        worst=Math.max(worst,Math.abs(clean(exactA.force-oldA.force)));
        measuredExact++;
      }
      if (exactB&&oldB) {
        worst=Math.max(worst,Math.abs(clean(exactB.force-oldB.force)));
        measuredOld++;
      }
      if (!exactA||!exactB||!oldA||!oldB||!spec) continue;
      const exactDelta=Math.abs(clean(exactA.force-exactB.force));
      const projectedDelta=Math.abs(clean(oldA.force-oldB.force));
      if ((exactDelta<=limit.tolerance)===(projectedDelta<=limit.tolerance)) continue;
      points.push({distance,delta:{exact:exactDelta,old:projectedDelta},
        index:{first:exactB.first,last:exactB.last}});
    }
    let last:number|null=null;
    for (const point of points) {
      const direction:Decision['direction']=point.delta.exact<=limit.tolerance?'fail':'pass';
      const prior=decisions.at(-1);
      const linked=prior!==undefined&&prior.direction===direction&&last!==null&&
        noGapBetween(grid,last,point.distance,limit.maxGap);
      if (linked) {
        prior.to=point.distance; prior.toIndex=Math.max(prior.toIndex,point.index.last);
        prior.exactDelta=Math.max(prior.exactDelta,point.delta.exact);
        prior.projectedDelta=Math.max(prior.projectedDelta,point.delta.old);
      } else {
        decisions.push({curve:'specimen',from:point.distance,to:point.distance,
          fromIndex:point.index.first,toIndex:point.index.last,
          exactDelta:point.delta.exact,projectedDelta:point.delta.old,direction});
      }
      last=point.distance;
    }
    windows.push({phase:limit.phase,from:limit.from,to:limit.to,tolerance:limit.tolerance,
      reference:ref!==null,specimen:spec!==null,collisions:collisionsRow,decisions,
      compared:{reference:measuredExact,specimen:measuredOld},maxForceDeviation:worst});
  }
  if (!windows.length) throw new BadRecord('impact','no comparison window matches the request');
  const collisions=windows.reduce((n,w)=>n+w.collisions.length,0);
  const decisions=windows.reduce((n,w)=>n+w.decisions.length,0);
  return {format:'legacy-impact',version:1,plan:hash(canonical(plan)),standard:plan.standard,
    specimen,cycle,entries:input.identity,windows,collisions,decisions};
}

export function encodeImpact(report:ImpactReport):Buffer {
  const data=Buffer.from(canonical(report));
  if (data.length>MAX_REPORT_BYTES) throw new BadRecord('budget','impact report exceeds its byte budget');
  return Buffer.concat([data,hashBytes(data)]);
}

/** Verify an impact report's outer digest and canonical document. */
export function readImpact(bytes:Buffer):ImpactReport {
  if (bytes.length<=32||bytes.length>MAX_REPORT_BYTES+32) {
    throw new BadRecord('budget','impact report is outside its byte budget');
  }
  const body=bytes.subarray(0,-32);
  if (!hashBytes(body).equals(bytes.subarray(-32))) {
    throw new BadRecord('impact-hash','impact report digest mismatch',body.length);
  }
  const report=readJSON(body) as ImpactReport;
  if (canonical(report)!==body.toString('utf8')) throw new BadRecord('impact','noncanonical impact report');
  return report;
}

/** Recompute an impact report from the case and compare it with the stored evidence. */
export function verifyImpact(bytes:Buffer,plan:Plan,input:Intake):ImpactReport {
  const stored=readImpact(bytes);
  const fresh=legacyImpact(plan,input,stored.specimen,stored.cycle);
  if (canonical(fresh)!==canonical(stored)) {
    throw new BadRecord('impact','stored impact report cannot be reproduced from this case');
  }
  return stored;
}
