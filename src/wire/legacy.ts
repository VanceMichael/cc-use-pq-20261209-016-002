import { BadRecord, canonical, fingerprint, hash, hashBytes, list, name, object, one, readJSON, whole } from '../values.js';
import { createCassette, openCassette, MAX_CASSETTE, lots, type Lot } from './cassette.js';
import {
  MAX_FORCE, MAX_POINTS, MAX_PRECISION, MAX_SEEK, directions, type Direction, type Point, type Series,
} from './curve.js';

export const LEGACY_FORCE_UNIT=1;
export const LEGACY_DISTANCE_UNIT=1;
export const MAX_MANIFEST_BYTES=16*1024*1024;
export const MAX_LEGACY_FRAMES=1024;

const ID='legacy-manifest';
const DIGEST=/^[a-f0-9]{64}$/;

/** One source sample projected onto the old machine's integer lattice. */
export interface LegacySample {
  /** Original position in the source curve. */
  index:number;
  /** Exact position in 10^-distancePrecision units. */
  distance:number;
  /** Exact load in 10^-forcePrecision units, or null when unmeasured. */
  force:number|null;
  /** Old-machine position, or null when this sample was omitted. */
  oldDistance:number|null;
  /** Old-machine load, or null when unmeasured or omitted. */
  oldForce:number|null;
  /** oldForce minus the exact load, in old load units. */
  forceDeviation:number|null;
  /** oldDistance minus the exact position, in old distance units. */
  distanceDeviation:number|null;
}

export interface Paused {
  /** Collision span in 10^-distancePrecision units, inclusive of the two measurements. */
  from:number;
  to:number;
  fromIndex:number;
  toIndex:number;
  reason:'collision';
}

export interface ProjectedFrame {
  series:Series;
  samples:LegacySample[];
  paused:Paused[];
  kept:number;
  omitted:number;
  maxForceDeviation:number;
}

function exact(value:number,precision:number,label:string):number {
  const product=value*10**precision;
  const rounded=Math.round(product);
  if (!Number.isSafeInteger(rounded)||Math.abs(product-rounded)>1e-6) {
    throw new BadRecord('legacy',label+' cannot be represented at the declared precision');
  }
  return rounded;
}

/**
 * Project a precise curve onto the old analyser's integer lattice.
 *
 * Every one-unit distance slot retains its first sample in source order; later
 * samples that share the slot are omitted and the exact span they cover is
 * published as a paused subinterval.  Values round half away from zero, so a
 * retained load deviates by at most half an old load unit.  The source series
 * is never modified.
 */
export function projectFrame(series:Series):ProjectedFrame {
  const dp=series.distancePrecision,fp=series.forcePrecision;
  if (dp<0||dp>MAX_PRECISION||fp<0||fp>MAX_PRECISION) {
    throw new BadRecord('legacy','source precision is outside the supported range');
  }
  const dScale=10**dp,fScale=10**fp;
  const slots=new Map<number,{first:number;low:number;high:number}>();
  const rows:{index:number;units:number;unitsForce:number|null;slot:number}[]=[];
  series.points.forEach((point:Point,index:number)=>{
    const distance=exact(point.distance,dp,'displacement');
    const force=point.force===null?null:exact(point.force,fp,'load');
    const slot=Math.round(distance/dScale);
    if (slot<0||slot>MAX_SEEK) throw new BadRecord('legacy','position cannot be written to the old machine');
    if (force!==null&&force>MAX_FORCE*fScale) {
      throw new BadRecord('legacy','load cannot be written to the old machine');
    }
    rows.push({index,units:distance,unitsForce:force,slot});
    const prior=slots.get(slot);
    if (!prior) slots.set(slot,{first:index,low:distance,high:distance});
    else { prior.low=Math.min(prior.low,distance); prior.high=Math.max(prior.high,distance); }
  });
  const samples:LegacySample[]=[];
  let kept=0,omitted=0,worst=0;
  for (const row of rows) {
    const slot=slots.get(row.slot)!;
    if (row.index!==slot.first) {
      omitted++;
      samples.push({index:row.index,distance:row.units,force:row.unitsForce,
        oldDistance:null,oldForce:null,forceDeviation:null,distanceDeviation:null});
      continue;
    }
    kept++;
    const oldForce=row.unitsForce===null?null:Math.round(row.unitsForce/fScale);
    if (oldForce!==null&&(oldForce<0||oldForce>MAX_FORCE)) {
      throw new BadRecord('legacy','rounded load cannot be written to the old machine');
    }
    const forceDeviation=row.unitsForce===null?null:(row.unitsForce-oldForce!*fScale)/fScale;
    const distanceDeviation=(row.units-row.slot*dScale)/dScale;
    if (forceDeviation!==null) worst=Math.max(worst,Math.abs(forceDeviation));
    samples.push({index:row.index,distance:row.units,force:row.unitsForce,
      oldDistance:row.slot,oldForce,forceDeviation,distanceDeviation});
  }
  const paused:Paused[]=[];
  for (const slot of slots.values()) {
    if (slot.high<=slot.low) continue;
    const span=samples.filter(s=>s.distance>=slot.low&&s.distance<=slot.high);
    paused.push({from:slot.low,to:slot.high,fromIndex:Math.min(...span.map(s=>s.index)),
      toIndex:Math.max(...span.map(s=>s.index)),reason:'collision'});
  }
  paused.sort((a,b)=>a.from-b.from);
  if (worst>LEGACY_FORCE_UNIT) throw new BadRecord('legacy','projected load deviation exceeds one old load unit');
  return {series,samples,paused,kept,omitted,maxForceDeviation:worst};
}

export interface ManifestFrame {
  ordinal:number;
  sourceFrame:string;
  sourceOffset:number;
  sourceSize:number;
  outputFrame:string;
  specimen:string;
  apparatus:string;
  phase:Direction;
  cycle:number;
  distancePrecision:number;
  forcePrecision:number;
  samples:LegacySample[];
  paused:Paused[];
  maxForceDeviation:number;
}

export interface LegacyManifest {
  format:string;
  version:number;
  source:{cassette:string;size:number;lab:string;campaign:string;lot:Lot;serial:number};
  output:{cassette:string;size:number;serial:number};
  frames:ManifestFrame[];
  maxForceDeviation:number;
}

export interface LegacyExport {
  output:Buffer;
  manifest:Buffer;
  frames:{ordinal:number;kept:number;omitted:number;paused:number;maxForceDeviation:number}[];
}

function encodeManifest(body:LegacyManifest):Buffer {
  const data=Buffer.from(canonical(body));
  if (data.length>MAX_MANIFEST_BYTES) throw new BadRecord('budget','legacy manifest exceeds its byte budget');
  return Buffer.concat([data,hashBytes(data)]);
}

function deviation(value:unknown,label:string):number|null {
  if (value===null) return null;
  if (typeof value!=='number'||!Number.isFinite(value)||Math.abs(value)>LEGACY_FORCE_UNIT) {
    throw new BadRecord('legacy','projected '+label+' exceeds one old unit');
  }
  return value;
}

function parseSample(raw:unknown,dp:number,fp:number):LegacySample {
  const s=object(raw,['index','distance','force','oldDistance','oldForce','forceDeviation',
    'distanceDeviation'],'legacy sample');
  const distance=whole(s.distance,'exact distance units',0,MAX_SEEK*10**dp);
  const force=s.force===null?null:whole(s.force,'exact load units',0,MAX_FORCE*10**fp);
  const oldDistance=s.oldDistance===null?null:whole(s.oldDistance,'old position',0,MAX_SEEK);
  const oldForce=s.oldForce===null?null:whole(s.oldForce,'old load',0,MAX_FORCE);
  const forceDeviation=deviation(s.forceDeviation,'load deviation');
  const distanceDeviation=deviation(s.distanceDeviation,'distance deviation');
  const index=whole(s.index,'sample index',0,MAX_POINTS-1);
  if ((oldDistance===null)!==(distanceDeviation===null)||(oldForce===null)!==(forceDeviation===null)) {
    throw new BadRecord('legacy','sample omission flags disagree with projected values');
  }
  if (oldDistance!==null&&oldDistance!==Math.round(distance/10**dp)) {
    throw new BadRecord('legacy','projected position does not belong to the exact sample');
  }
  if (oldForce!==null&&force!==null&&Math.abs((force-oldForce*10**fp)/10**fp-forceDeviation!)>1e-9) {
    throw new BadRecord('legacy','declared load deviation is wrong');
  }
  if (oldDistance!==null&&Math.abs(distance/10**dp-oldDistance-distanceDeviation!)>1e-9) {
    throw new BadRecord('legacy','declared distance deviation is wrong');
  }
  return {index,distance,force,oldDistance,oldForce,forceDeviation,distanceDeviation};
}

function parseManifest(raw:unknown):LegacyManifest {
  const head=object(raw,['format','version','source','output','frames','maxForceDeviation'],'legacy manifest');
  if (head.format!==ID||head.version!==1) throw new BadRecord('legacy','unknown legacy manifest format');
  const source=object(head.source,['cassette','size','lab','campaign','lot','serial'],'legacy source');
  const output=object(head.output,['cassette','size','serial'],'legacy output');
  const frames=list(head.frames,'legacy frames',1,MAX_LEGACY_FRAMES).map(value=>{
    const row=object(value,['ordinal','sourceFrame','sourceOffset','sourceSize','outputFrame','specimen',
      'apparatus','phase','cycle','distancePrecision','forcePrecision','samples','paused',
      'maxForceDeviation'],'legacy frame');
    const dp=whole(row.distancePrecision,'distance precision',0,MAX_PRECISION);
    const fp=whole(row.forcePrecision,'load precision',0,MAX_PRECISION);
    if (typeof row.sourceFrame!=='string'||!DIGEST.test(row.sourceFrame)||
        typeof row.outputFrame!=='string'||!DIGEST.test(row.outputFrame)) {
      throw new BadRecord('legacy','frame digest must be a SHA-256 digest');
    }
    const samples=list(row.samples,'legacy samples',1,MAX_POINTS).map(v=>parseSample(v,dp,fp));
    if (samples.some((s,i)=>s.index!==i)) throw new BadRecord('legacy','legacy sample order is broken');
    const paused=list(row.paused,'paused subintervals',0,MAX_POINTS).map(v=>{
      const p=object(v,['from','to','fromIndex','toIndex','reason'],'paused subinterval');
      const from=whole(p.from,'paused start',0,MAX_SEEK*10**dp);
      const to=whole(p.to,'paused end',0,MAX_SEEK*10**dp);
      const fromIndex=whole(p.fromIndex,'paused first index',0,MAX_POINTS-1);
      const toIndex=whole(p.toIndex,'paused last index',0,MAX_POINTS-1);
      if (from>=to||fromIndex>toIndex||p.reason!=='collision') {
        throw new BadRecord('legacy','invalid paused subinterval');
      }
      return {from,to,fromIndex,toIndex,reason:'collision' as const};
    });
    paused.sort((a,b)=>a.from-b.from);
    return {
      ordinal:whole(row.ordinal,'frame ordinal',0,MAX_LEGACY_FRAMES-1),
      sourceFrame:row.sourceFrame,sourceOffset:whole(row.sourceOffset,'source offset',0,MAX_CASSETTE),
      sourceSize:whole(row.sourceSize,'source size',46,MAX_CASSETTE),outputFrame:row.outputFrame,
      specimen:name(row.specimen,'specimen'),apparatus:name(row.apparatus,'apparatus'),
      phase:one(row.phase,directions,'phase'),cycle:whole(row.cycle,'cycle',1,65535),
      distancePrecision:dp,forcePrecision:fp,samples,paused,
      maxForceDeviation:deviation(row.maxForceDeviation,'frame load deviation')??0,
    };
  });
  const worst=deviation(head.maxForceDeviation,'load deviation')??0;
  return {
    format:ID,version:1,
    source:{cassette:fingerprint(source.cassette,'source cassette digest'),
      size:whole(source.size,'source size',33,MAX_CASSETTE),
      lab:name(source.lab,'laboratory'),campaign:name(source.campaign,'campaign'),
      lot:one(source.lot,lots,'lot'),serial:whole(source.serial,'source serial',1,0xffffffff)},
    output:{cassette:fingerprint(output.cassette,'output cassette digest'),
      size:whole(output.size,'output size',33,MAX_CASSETTE),
      serial:whole(output.serial,'output serial',1,0xffffffff)},
    frames,maxForceDeviation:worst,
  };
}

function projectedPoints(frame:ProjectedFrame):Point[] {
  return frame.samples.filter(s=>s.oldDistance!==null)
    .map(s=>({distance:s.oldDistance!,force:s.oldForce}));
}

/**
 * Write one integer curve per source curve for the old analyser, in source
 * order and phase, plus a manifest recording each source sample's exact
 * measurement and the old machine's projection of it.  Source bytes are only
 * read, never rewritten.
 */
export function makeLegacy(sourceBytes:Buffer,newSerial:number):LegacyExport {
  const source=openCassette(sourceBytes);
  if (source.problems.length) throw new BadRecord('legacy','cannot export while a source curve is unverified');
  if (source.serial===newSerial) throw new BadRecord('legacy','legacy cassette needs a distinct serial');
  const unique=new Set(source.frames.map(f=>[f.specimen,String(f.cycle),f.phase].join('/')));
  if (unique.size!==source.frames.length) {
    throw new BadRecord('legacy','source curves repeat a specimen/cycle/phase key');
  }
  const projections=source.frames.map(projectFrame);
  const frames=source.frames.map((frame,i)=>({
    specimen:frame.specimen,apparatus:frame.apparatus,phase:frame.phase,cycle:frame.cycle,
    points:projectedPoints(projections[i]!),form:'words' as const,distancePrecision:0,forcePrecision:0,
  }));
  const output=createCassette({lab:source.lab,campaign:source.campaign,lot:source.lot,
    serial:newSerial,frames});
  const legacy=openCassette(output);
  if (legacy.problems.length||legacy.frames.length!==source.frames.length) {
    throw new BadRecord('legacy','legacy cassette cannot be verified after writing');
  }
  const manifestFrames:ManifestFrame[]=source.frames.map((frame,i)=>{
    const projection=projections[i]!,written=legacy.frames[i]!;
    if (written.specimen!==frame.specimen||written.apparatus!==frame.apparatus||
        written.phase!==frame.phase||written.cycle!==frame.cycle||
        written.points.length!==projection.kept) {
      throw new BadRecord('legacy','legacy cassette does not preserve curve identity or order');
    }
    const retained=projection.samples.filter(s=>s.oldDistance!==null);
    for (let n=0;n<retained.length;n++) {
      const point=written.points[n]!,kept=retained[n]!;
      if (point.distance!==kept.oldDistance||point.force!==kept.oldForce) {
        throw new BadRecord('legacy','legacy cassette does not match the projected curve');
      }
    }
    return {
      ordinal:frame.ordinal,sourceFrame:frame.content,sourceOffset:frame.offset,sourceSize:frame.size,
      outputFrame:written.content,specimen:frame.specimen,apparatus:frame.apparatus,phase:frame.phase,
      cycle:frame.cycle,distancePrecision:frame.distancePrecision,forcePrecision:frame.forcePrecision,
      samples:projection.samples,paused:projection.paused,maxForceDeviation:projection.maxForceDeviation,
    };
  });
  const maxForceDeviation=projections.reduce((worst,row)=>Math.max(worst,row.maxForceDeviation),0);
  const manifest:LegacyManifest={
    format:ID,version:1,
    source:{cassette:source.key,size:source.size,lab:source.lab,campaign:source.campaign,
      lot:source.lot,serial:source.serial},
    output:{cassette:legacy.key,size:legacy.size,serial:legacy.serial},
    frames:manifestFrames,maxForceDeviation,
  };
  return {
    output,manifest:encodeManifest(manifest),
    frames:manifestFrames.map(frame=>({ordinal:frame.ordinal,
      kept:frame.samples.filter(s=>s.oldDistance!==null).length,
      omitted:frame.samples.filter(s=>s.oldDistance===null).length,paused:frame.paused.length,
      maxForceDeviation:frame.maxForceDeviation})),
  };
}

/** Verify a manifest's outer digest and canonical document without extra files. */
export function readManifest(manifestBytes:Buffer):LegacyManifest {
  if (manifestBytes.length<=32||manifestBytes.length>MAX_MANIFEST_BYTES+32) {
    throw new BadRecord('budget','legacy manifest is outside its byte budget');
  }
  const body=manifestBytes.subarray(0,-32);
  if (!hashBytes(body).equals(manifestBytes.subarray(-32))) {
    throw new BadRecord('legacy-hash','legacy manifest digest mismatch',body.length);
  }
  const manifest=parseManifest(readJSON(body));
  if (canonical(manifest)!==body.toString('utf8')) {
    throw new BadRecord('legacy','noncanonical legacy manifest');
  }
  return manifest;
}

export interface LegacyReading {
  index:number;
  /** Decimal measurement decoded independently from the untouched source. */
  exact:{distance:number;force:number|null};
  /** Old-machine integer reading, or null when omitted. */
  old:{distance:number;force:number|null}|null;
  forceDeviation:number|null;
  distanceDeviation:number|null;
}

export interface LegacyProof extends Omit<LegacyManifest,'frames'> {
  frames:(ManifestFrame&{readings:LegacyReading[]})[];
  /** Collision subintervals in decimal source distance, per frame. */
  paused:{frame:string;ordinal:number;from:number;to:number;fromIndex:number;toIndex:number}[];
  digest:string;
}

/**
 * Read the manifest back against the untouched source and the written old
 * cassette.  Exact measurements come from decoding the source curve itself,
 * never from the projection, so the check is independent of the rounded values
 * written for the old machine.
 */
export function readLegacy(manifestBytes:Buffer,sourceBytes:Buffer,legacyBytes:Buffer):LegacyProof {
  const manifest=readManifest(manifestBytes);
  const source=openCassette(sourceBytes);
  if (source.key!==manifest.source.cassette||source.size!==manifest.source.size||
      source.lab!==manifest.source.lab||source.campaign!==manifest.source.campaign||
      source.lot!==manifest.source.lot||source.serial!==manifest.source.serial) {
    throw new BadRecord('legacy','manifest does not belong to this source cassette');
  }
  if (source.problems.length) throw new BadRecord('legacy','source cassette has unreadable curves');
  const legacy=openCassette(legacyBytes);
  if (legacy.key!==manifest.output.cassette||legacy.size!==manifest.output.size||
      legacy.serial!==manifest.output.serial) {
    throw new BadRecord('legacy','manifest does not belong to this old-machine cassette');
  }
  if (legacy.problems.length||legacy.frames.length!==manifest.frames.length||
      source.frames.length!==manifest.frames.length) {
    throw new BadRecord('legacy','cassette frame counts disagree with the manifest');
  }
  let worst=0;
  const paused:LegacyProof['paused']=[];
  const frames=manifest.frames.map((frame,i)=>{
    const actual=source.frames[i]!,written=legacy.frames[i]!;
    if (actual.content!==frame.sourceFrame||actual.offset!==frame.sourceOffset||
        actual.size!==frame.sourceSize||written.content!==frame.outputFrame) {
      throw new BadRecord('legacy','manifest frame positions or digests disagree with the files');
    }
    if (actual.specimen!==frame.specimen||actual.apparatus!==frame.apparatus||
        actual.phase!==frame.phase||actual.cycle!==frame.cycle) {
      throw new BadRecord('legacy','manifest frame identity disagrees with the source');
    }
    const projection=projectFrame(actual);
    if (canonical(projection.samples)!==canonical(frame.samples)||
        canonical(projection.paused)!==canonical(frame.paused)||
        projection.maxForceDeviation!==frame.maxForceDeviation) {
      throw new BadRecord('legacy','legacy manifest is not reproducible from the source curve');
    }
    const retained=projection.samples.filter(s=>s.oldDistance!==null);
    if (written.points.length!==retained.length) {
      throw new BadRecord('legacy','old-machine curve length disagrees with the projection');
    }
    for (let n=0;n<retained.length;n++) {
      const point=written.points[n]!,kept=retained[n]!;
      if (point.distance!==kept.oldDistance||point.force!==kept.oldForce) {
        throw new BadRecord('legacy','old-machine curve disagrees with the projection');
      }
    }
    const readings=projection.samples.map(sample=>{
      const point=actual.points[sample.index]!;
      if (sample.forceDeviation!==null) worst=Math.max(worst,Math.abs(sample.forceDeviation));
      return {
        index:sample.index,
        exact:{distance:point.distance,force:point.force},
        old:sample.oldDistance===null?null:{distance:sample.oldDistance,force:sample.oldForce},
        forceDeviation:sample.forceDeviation,distanceDeviation:sample.distanceDeviation,
      };
    });
    const dScale=10**frame.distancePrecision;
    for (const range of frame.paused) {
      paused.push({frame:actual.content,ordinal:frame.ordinal,from:range.from/dScale,
        to:range.to/dScale,fromIndex:range.fromIndex,toIndex:range.toIndex});
    }
    return {...frame,readings};
  });
  if (worst>manifest.maxForceDeviation+1e-9||worst>LEGACY_FORCE_UNIT) {
    throw new BadRecord('legacy','read-back load deviation exceeds the declared bound');
  }
  return {...manifest,frames,paused,digest:hash(manifestBytes)};
}
