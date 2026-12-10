import { BadRecord, clean, hash, hashBytes, one, real, scaled, whole } from '../values.js';
import { Builder, Cursor } from './cursor.js';

export const MAX_POINTS=2048;
export const MAX_FORCE=30000;
export const MAX_SEEK=60000;
export const MAX_CURVE_BYTES=32*1024;
export const MIN_CURVE_BYTES=46;
export const MAX_PRECISION=4;
export const directions=['loading','unloading'] as const;
export const forms=['words','steps'] as const;
export type Direction=(typeof directions)[number];
export type Form=(typeof forms)[number];

export interface Point { distance:number; force:number|null }
export interface SeriesInput {
  specimen:string;
  apparatus:string;
  phase:Direction;
  cycle:number;
  points:readonly Point[];
  form?:Form;
  distancePrecision?:number;
  forcePrecision?:number;
}
export interface Series extends Omit<SeriesInput,'points'|'form'|'distancePrecision'|'forcePrecision'> {
  points:Point[];
  form:Form;
  distancePrecision:number;
  forcePrecision:number;
  content:string;
}

function precision(value:number|undefined,label:string):number {
  const digits=value??0;
  if (!Number.isSafeInteger(digits) || digits<0 || digits>MAX_PRECISION) {
    throw new BadRecord('precision', label + ` must be a whole number of decimal places between 0 and ${MAX_PRECISION}`);
  }
  return digits;
}

function required(value:number,label:string):number {
  for (let digits=0;digits<=MAX_PRECISION;digits++) {
    if (Math.abs(value*10**digits-Math.round(value*10**digits))<=1e-6) return digits;
  }
  throw new BadRecord('precision', `${label} needs more than ${MAX_PRECISION} decimal places`);
}

function infer(points:readonly Point[],declared:number|undefined,label:'distance'|'force'):number {
  if (declared!==undefined) {
    const digits=precision(declared,label+' precision');
    const scale=10**digits;
    for (const p of points) {
      const value=label==='distance'?p.distance:p.force;
      if (value===null) continue;
      if (Math.abs(value*scale-Math.round(value*scale))>1e-6) {
        throw new BadRecord('precision', `${label} sample is finer than the declared ${digits}-place precision`);
      }
    }
    return digits;
  }
  let digits=0;
  for (const p of points) {
    const value=label==='distance'?p.distance:p.force;
    if (value===null) continue;
    digits=Math.max(digits,required(value,label));
  }
  return digits;
}

function inspect(points:readonly Point[],direction:Direction):void {
  whole(points.length,'series readings',1,MAX_POINTS);
  let previous:number|undefined;
  for (const p of points) {
    real(p.distance,'displacement',0,MAX_SEEK);
    if (p.force!==null) real(p.force,'load',0,MAX_FORCE);
    if (previous!==undefined && (direction==='loading'?p.distance<=previous:p.distance>=previous)) {
      throw new BadRecord('direction','displacement must move in the declared direction');
    }
    previous=p.distance;
  }
}

function raw(out:Builder,p:Point,dp:number,fp:number,version:number):void {
  if (version===1) {
    out.u16(p.distance);
    out.i16(p.force??-1);
  } else {
    const distance=scaled(p.distance,'displacement',0,MAX_SEEK,dp);
    if (distance>=2**32) throw new BadRecord('precision','displacement exceeds the exact integer range');
    out.u32(distance);
    const force=p.force===null?-1:scaled(p.force,'load',0,MAX_FORCE,fp);
    if (force>=2**31) throw new BadRecord('precision','load exceeds the exact integer range');
    out.i32(force);
  }
}

function readRaw(input:Cursor,dp:number,fp:number,version:number):Point {
  if (version===1) {
    const distance=input.u16();
    const f=input.i16();
    if (distance>MAX_SEEK || f<-1 || f>MAX_FORCE) {
      input.problem('point','sample is outside its range');
    }
    return {distance,force:f===-1?null:f};
  }
  const distance=input.u32(),f=input.i32();
  const scaleD=10**dp,scaleF=10**fp;
  if (distance>MAX_SEEK*scaleD || f<-1 || f>MAX_FORCE*scaleF) {
    input.problem('point','sample is outside its range');
  }
  return {distance:clean(distance/scaleD),force:f===-1?null:clean(f/scaleF)};
}

function jumpCode(units:number):number|undefined {
  if (units>=1 && units<=63) return units;
  if (units%100===0 && units/100>=1 && units/100<=128) return 63+units/100;
  if (units%10000===0 && units/10000>=1 && units/10000<=64) return 191+units/10000;
  return undefined;
}

function stepwise(points:readonly Point[],phase:Direction,dp:number,fp:number,version:number):Buffer {
  const out=new Builder();
  raw(out,points[0]!,dp,fp,version);
  const scaleD=10**dp,scaleF=10**fp;
  for (let i=1;i<points.length;i++) {
    const last=points[i-1]!,now=points[i]!;
    if (version===1) {
      const jump=phase==='loading'?now.distance-last.distance:last.distance-now.distance;
      if (jump<=63 && last.force!==null && now.force!==null) {
        const delta=now.force-last.force;
        if (delta>=-128 && delta<=127) {
          out.u8(jump); out.i8(delta); continue;
        }
      }
    } else {
      const jump=phase==='loading'
        ? scaled(now.distance,'displacement',0,MAX_SEEK,dp)-scaled(last.distance,'displacement',0,MAX_SEEK,dp)
        : scaled(last.distance,'displacement',0,MAX_SEEK,dp)-scaled(now.distance,'displacement',0,MAX_SEEK,dp);
      const code=jumpCode(jump);
      if (code!==undefined && last.force!==null && now.force!==null) {
        const delta=scaled(now.force,'load',0,MAX_FORCE,fp)-scaled(last.force,'load',0,MAX_FORCE,fp);
        if (delta>=-128 && delta<=127) {
          out.u8(code); out.i8(delta); continue;
        }
      }
    }
    out.u8(0);
    raw(out,now,dp,fp,version);
  }
  return out.finish();
}

function readSteps(input:Cursor,count:number,phase:Direction,dp:number,fp:number,version:number):Point[] {
  const points=[readRaw(input,dp,fp,version)];
  const polarity=phase==='loading'?1:-1;
  const scaleD=10**dp,scaleF=10**fp;
  const limitD=MAX_SEEK*scaleD,limitF=MAX_FORCE*scaleF;
  while (points.length<count) {
    const jump=input.u8();
    if (jump===0) {
      points.push(readRaw(input,dp,fp,version));
      continue;
    }
    let units:number;
    if (version===1) units=jump;
    else if (jump<=63) units=jump;
    else if (jump<=191) units=(jump-63)*100;
    else units=(jump-191)*10000;
    if (version===1 && jump>63) input.problem('step','reserved displacement step');
    const last=points.at(-1)!;
    if (last.force===null) input.problem('step','a delta must have a preceding measured force');
    const lastD=Math.round(last.distance*scaleD),lastF=Math.round(last.force*scaleF);
    const distance=lastD+units*polarity,force=lastF+input.i8();
    if (distance<0 || distance>limitD || force<0 || force>limitF) {
      input.problem('point','cumulative sample is outside its range');
    }
    points.push({distance:clean(distance/scaleD),force:clean(force/scaleF)});
  }
  return points;
}

export function encodeSeries(series:SeriesInput):Buffer {
  const phase=one(series.phase,directions,'load phase');
  inspect(series.points,phase);
  const dp=infer(series.points,series.distancePrecision,'distance');
  const fp=infer(series.points,series.forcePrecision,'force');
  const version=dp>0||fp>0?2:1;
  let steps:Buffer|undefined;
  let form=series.form;
  if (form!=='words') steps=stepwise(series.points,phase,dp,fp,version);
  form=form??(steps!.length<(version===1?4:8)*series.points.length?'steps':'words');
  one(form,forms,'force representation');
  const out=new Builder();
  out.write(Buffer.from('PC'));
  out.u8(version);
  out.u8(directions.indexOf(phase));
  out.u8(forms.indexOf(form));
  out.text(series.specimen,'specimen');
  out.text(series.apparatus,'apparatus');
  out.u16(whole(series.cycle,'cycle',1,65535));
  out.u16(series.points.length);
  if (version===2) {
    out.u8(dp);
    out.u8(fp);
  }
  if (form==='steps') out.write(steps!);
  else for (const p of series.points) raw(out,p,dp,fp,version);
  const body=out.finish();
  return Buffer.concat([body,hashBytes(body)]);
}

export function decodeSeries(bytes:Buffer,offset=0):Series {
  if (bytes.length<MIN_CURVE_BYTES || bytes.length>MAX_CURVE_BYTES) {
    throw new BadRecord('series-size','curve frame is outside its size bounds',offset);
  }
  const body=bytes.subarray(0,-32);
  if (!hashBytes(body).equals(bytes.subarray(-32))) {
    throw new BadRecord('series-hash','curve frame digest mismatch',offset+body.length);
  }
  const input=new Cursor(body,offset);
  if (!input.take(2).equals(Buffer.from('PC'))) input.problem('series-marker','bad curve frame marker');
  const version=input.u8();
  if (version!==1 && version!==2) input.problem('series-version','unsupported curve frame version');
  const phase=directions[input.u8()], form=forms[input.u8()];
  if (!phase || !form) return input.problem('series-type','reserved curve phase or representation');
  const specimen=input.text('specimen'),apparatus=input.text('apparatus');
  const cycle=input.u16(),count=input.u16();
  if (!cycle || count<1 || count>MAX_POINTS) input.problem('series-count','curve cycle or count is invalid');
  let dp=0,fp=0;
  if (version===2) {
    dp=input.u8(); fp=input.u8();
    if (dp>MAX_PRECISION || fp>MAX_PRECISION) input.problem('precision','curve declares unsupported precision');
    if (dp===0 && fp===0) input.problem('series-version','precision version declares no decimal place');
  }
  const points=form==='steps'?readSteps(input,count,phase,dp,fp,version):[];
  if (form==='words') {
    for (let n=0;n<count;n++) points.push(readRaw(input,dp,fp,version));
  }
  input.end('curve');
  try {
    inspect(points,phase);
  } catch (error) {
    if (!(error instanceof BadRecord)) throw error;
    throw new BadRecord(error.code,error.message,offset);
  }
  return {specimen,apparatus,phase,cycle,points,form,distancePrecision:dp,forcePrecision:fp,content:hash(bytes)};
}
