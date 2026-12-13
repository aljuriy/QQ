/* QQ visual search. This worker only receives a tiny local pixel grid.
   The browser sends no customer photo, coordinates or match scores to a server. */
'use strict';
const W=32, H=48, N=W*H;
const abs=Math.abs, min=Math.min, max=Math.max;
const clip=(x,lo,hi)=>max(lo,min(hi,x));
let photos=[],items=[],covers=[];
function grid(rgba,start=0,stride=W){
  const y=new Uint8Array(N), u=new Int16Array(N),v=new Int16Array(N);
  let sum=0,sq=0,energy=0;
  for(let row=0,i=0;row<H;row++){
    let src=(start+row*stride)*4;
    for(let x=0;x<W;x++,i++,src+=4){
      const r=rgba[src],g=rgba[src+1],b=rgba[src+2];
      const l=(77*r+150*g+29*b+128)>>8;
      y[i]=l; u[i]=r-l; v[i]=b-l;
      sum+=l; sq+=l*l;
      if(x) energy+=abs(y[i]-y[i-1]);
      if(row)energy+=abs(y[i]-y[i-W]);
    }
  }
  return {y,u,v,sd:Math.sqrt(max(0,sq/N-(sum/N)**2)),energy:energy/(2*N)};
}
function init({rgba,stride,products}){
  photos=[];covers=[];items=products;
  const cols=stride/W;
  for(let p=0;p<items.length;p++){
    covers.push(photos.length);
    for(const aspect of items[p].aspects){
      const n=photos.length;
      const start=(n%cols)*W+Math.floor(n/cols)*stride*H;
      if(!aspect || (start+(H-1)*stride+W)*4>rgba.length)throw Error('image catalog');
      photos.push({...grid(rgba,start,stride),aspect:aspect/1000,p});
    }
  }
}
function allowed(p,filter){
  return (!filter.family || p.family===filter.family) && (!filter.belt||p.belt);
}
// Compare every angle, including mirrored camera images. A common plain studio
// background should not outweigh differences around the bodice and waist.
function whole(q,r,flip=false,stop=Infinity,step=2){
  let total=0,weight=0;
  const end=stop*N*1.7/(step*step);
  for(let y=1;y<H;y+=step){
    for(let x=1;x<W;x+=step){
      const i=y*W+x,j=flip?y*W+(W-1-x):i;
      const w=x>=8&&x<24&&y>=8&&y<43?2.6:1;
      total+=w*(abs(q.y[i]-r.y[j])+.9*abs(q.u[i]-r.u[j])+.76*abs(q.v[i]-r.v[j]));
      weight+=w;
    }
    if(total>end)return Infinity;
  }
  return total/weight;
}
function distinct(candidates){
  candidates.sort((a,b)=>a.cost-b.cost);
  const seen=new Set();
  return candidates.filter(r=>{
    if(seen.has(r.p))return false;
    seen.add(r.p);return true;
  });
}
function wholeCandidates(q,aspect){
  const best=[];
  let cutoff=48;
  for(const ref of photos){
    if(abs(Math.log(aspect/ref.aspect))>.135)continue;
    for(let k=0;k<2;k++){
      const cost=whole(q,ref,k,cutoff);
      if(cost>=cutoff)continue;
      best.push({p:ref.p,cost,ref,flip:k});
      if(best.length>50){
        best.sort((a,b)=>a.cost-b.cost);best.length=24;cutoff=best[23].cost;
      }
    }
  }
  return distinct(best).slice(0,10);
}
// A small alignment search matches a cropped query to a sub-rectangle of
// a reference, keeping aspect ratio. Work on a shortlist at higher resolution.
const GX=8,GY=10;
function sample(q){
  const buf=new Float32Array(GX*GY*3);
  for(let y=0,i=0;y<GY;y++)for(let x=0;x<GX;x++){
    const px=4*x+1,py=Math.floor((y+.5)*H/GY)-1;
    const a=py*W+px;
    for(const c of [q.y,q.u,q.v])buf[i++]=(c[a]+c[a+1]+c[a+W]+c[a+W+1])*.25;
  }
  return buf;
}
const cols=new Int32Array(GX);
function coarse(a,r,x,y,w,h,limit){
  let loss=0,t=0;
  for(let i=0;i<GX;i++)cols[i]=min(W-1,(x+(i+.5)*w/GX)|0);
  for(let j=0;j<GY;j++){
    const row=min(H-1,(y+(j+.5)*h/GY)|0)*W;
    for(let i=0;i<GX;i++){
      const k=row+cols[i];
      loss+=abs(a[t++]-r.y[k])+.88*abs(a[t++]-r.u[k])+.76*abs(a[t++]-r.v[k]);
    }
    if(loss>=limit)return Infinity;
  }
  return loss;
}
const scales=[1,.91,.82,.73,.64,.55,.46,.37,.28,.21];
function scan(a,ratio,ref,limit){
  const sx=min(W,H*ratio), sy=min(H,W/ratio);
  let bx=0,by=0,bw=0,bh=0;
  for(const z of scales){
    const w=sx*z,h=sy*z;
    if(w<5.7 || h<4.5)break;
    const nx=Math.ceil((W-w)/max(2.9,w*.14)),ny=Math.ceil((H-h)/max(3.2,h*.135));
    for(let j=0;j<=ny;j++){
      const y=ny?(H-h)*j/ny:0;
      for(let i=0;i<=nx;i++){
        const x=nx?(W-w)*i/nx:0;
        const loss=coarse(a,ref,x,y,w,h,limit);
        if(loss<limit){limit=loss;bx=x;by=y;bw=w;bh=h;}
      }
    }
  }
  return bw?{x:bx,y:by,w:bw,h:bh,cost:limit/(GX*GY),ref,p:ref.p}:null;
}
function refine(a,s){
  let loss=s.cost*(GX*GY);
  const {x,y,w,h,ref}=s;
  for(let f=-2;f<=2;f++){
    const sw=w*(1+f*.052),sh=h*(1+f*.052);
    if(sw>W+.1||sh>H+.1)continue;
    for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){
      const l=clip(x+(w-sw)/2+dx*.75,0,W-sw),t=clip(y+(h-sh)/2+dy,0,H-sh);
      const e=coarse(a,ref,l,t,sw,sh,loss);
      if(e<loss){loss=e;s.x=l;s.y=t;s.w=sw;s.h=sh;}
    }
  }
  s.cost=loss/(GX*GY);
}
// Subpixel verification. Compare centered brightness, color and direction of
// local contrast independently, so a matching fabric color alone cannot win.
function check(q,s,step=2){
  const r=s.ref;
  let sy=0,ry=0,s2=0,r2=0,cross=0,color=0,absY=0,n=0,edges=0,err=0;
  const prev=new Float32Array(W);
  for(let j=1;j<H;j+=step){
    const fy=clip(s.y+(j+.5)*s.h/H-.5,0,H-1),y0=Math.floor(fy),dy=fy-y0;
    let last=0;
    for(let i=1;i<W;i+=step){
      const fx=clip(s.x+(s.flip?W-i-.5:i+.5)*s.w/W-.5,0,W-1);
      const x0=Math.floor(fx),dx=fx-x0;
      const a=y0*W+x0,b=x0===W-1?a:a+1,c=y0===H-1?a:a+W,d=y0===H-1?b:b+W;
      const A=(1-dx)*(1-dy),B=dx*(1-dy),C=(1-dx)*dy,D=dx*dy;
      const k=j*W+i;
      const v=q.y[k],l=A*r.y[a]+B*r.y[b]+C*r.y[c]+D*r.y[d];
      sy+=v;ry+=l;s2+=v*v;r2+=l*l;cross+=v*l;absY+=abs(v-l);
      color+=abs(q.u[k]-A*r.u[a]-B*r.u[b]-C*r.u[c]-D*r.u[d])+.8*abs(q.v[k]-A*r.v[a]-B*r.v[b]-C*r.v[c]-D*r.v[d]);
      if(i>1){edges+=abs(v-q.y[k-step])+abs(l-last);err+=abs((v-q.y[k-step])-(l-last));}
      if(j>1){edges+=abs(v-q.y[k-W*step])+abs(l-prev[i]);err+=abs((v-q.y[k-W*step])-(l-prev[i]));}
      last=l;prev[i]=l;n++;
    }
  }
  const corr=(n*cross-sy*ry)/Math.sqrt(max(1,(n*s2-sy*sy)*(n*r2-ry*ry)));
  const edge=1-err/max(1,edges);
  const chroma=color/n, raw=absY/n;
  const cost=.57*raw+chroma+25*(1-corr)+10*(1-edge);
  return {...s,cost,chroma,raw,corr,edge};
}
// A crop enlarges the source, particularly the lower-resolution color planes.
// Compare at the atlas resolution too, retaining the original edge evidence.
function smooth(plane,rx,ry){
  const temp=new Float32Array(N),out=new Float32Array(N);
  for(let y=0;y<H;y++){
    const row=y*W;
    let v=0;
    for(let i=-rx;i<=rx;i++)v+=plane[row+max(0,i)];
    for(let x=0;x<W;x++){
      temp[row+x]=v/(2*rx+1);
      v+=plane[row+min(W-1,x+rx+1)]-plane[row+max(0,x-rx)];
    }
  }
  for(let x=0;x<W;x++){
    let v=0;
    for(let i=-ry;i<=ry;i++)v+=temp[x+W*max(0,i)];
    for(let y=0;y<H;y++){
      out[y*W+x]=v/(2*ry+1);
      v+=temp[x+W*min(H-1,y+ry+1)]-temp[x+W*max(0,y-ry)];
    }
  }
  return out;
}
function align(q,box){
  let best=check(q,box,3);
  for(const delta of [1,.43,.2]){
    const {x,y,w,h}=best;
    for(const scale of [1,1-.047*delta,1+.047*delta]){
      const rw=w*scale,rh=h*scale;
      if(rw>W+.01||rh>H+.01)continue;
      for(const dx of [-delta,0,delta])for(const dy of [-delta,0,delta]){
        const hit=check(q,{...box,x:clip(x+(w-rw)/2+dx,0,W-rw),y:clip(y+(h-rh)/2+dy,0,H-rh),w:rw,h:rh},3);
        if(hit.cost<best.cost)best=hit;
      }
    }
  }
  const match=check(q,best);
  if(best.w>=27&&best.h>=38)return match;
  const blur=(p,r)=>smooth(p,min(5,Math.round(r*W/best.w)),min(8,Math.round(r*H/best.h)));
  const soft=check({y:blur(q.y,.5),u:blur(q.u,1.05),v:blur(q.v,1.05)},best);
  for(const prop of ['cost','chroma','raw','corr','edge'])match[prop]=.3*match[prop]+.7*soft[prop];
  return match;
}
function regions(q,aspect){
  const a=sample(q),out=[];
  let limit=43;
  for(const ref of photos){
    const s=scan(a,(aspect/ref.aspect)*(W/H),ref,limit*GX*GY);
    if(s){
      out.push(s);
      if(out.length>160){out.sort((a,b)=>a.cost-b.cost);out.length=80;limit=out[79].cost;}
    }
  }
  out.sort((a,b)=>a.cost-b.cost);out.length=min(96,out.length);
  for(const b of out) refine(a,b);
  out.sort((a,b)=>a.cost-b.cost);
  const ranked=distinct(out.slice(0,36).map(b=>align(q,b)));
  // An angle with a similar silhouette can localize the detail better than
  // the original shot. Check that position across the leading products' views.
  if(verified(ranked,true))return ranked;
  const more=[];
  for(const box of ranked.slice(0,4)){
    const start=covers[box.p];
    for(let j=0;j<items[box.p].aspects.length;j++){
      const ref=photos[start+j];
      if(ref===box.ref || abs(Math.log(ref.aspect/box.ref.aspect))>.12)continue;
      const w=box.w*box.ref.aspect/ref.aspect;
      if(w>W)continue;
      more.push(align(q,{...box,ref,w,x:clip(box.x+(box.w-w)/2,0,W-w)}));
    }
  }
  return distinct(ranked.concat(more));
}
function verified(list,crop){
  const a=list[0], b=list[1];
  if(!a||a.chroma>19||a.raw>24)return false;
  if(crop && a.w>W*.94 && a.h>H*.94)crop=false;
  const gap=(b?.cost??60)-a.cost;
  // A small waist crop can have weak contrast or strong chroma subsampling.
  // Require agreement on its structure AND a substantial lead over every other SKU.
  if(crop && a.raw<10 && a.cost<27 && gap>10 && a.corr>.815 && a.edge>.49)return true;
  if(a.chroma>13)return false;
  if(a.cost<=9.8&&a.corr>=.96&&a.edge>=.62&&gap>1.6)return true;
  if(!crop)return a.corr>.927&&a.edge>.58&&a.cost<21&&gap>=3.4;
  return a.corr>.866&&a.edge>.43&&a.cost<23&&gap>=3.25&&a.cost<=.87*(b?.cost??60);
}
function related(p){
  const base=items[p], cover=photos[covers[p]], byModel=new Map();
  for(let i=0;i<items.length;i++){
    const cur=items[i];
    if(cur.model===base.model||cur.family!==base.family||!cur.available||cur.belt!==base.belt)continue;
    if([0,1].some(k=>cur.meta[k]&&base.meta[k]&&cur.meta[k]!==base.meta[k]))continue;
    const ref=photos[covers[i]];
    const look=whole(cover,ref);
    if(look>89)continue;
    const tags=base.meta[2].split(',').filter(Boolean), shared=tags.filter(t=>cur.meta[2].includes(t)).length;
    const cost=look-4*shared-3*Number(!!cur.meta[0]&&cur.meta[0]===base.meta[0])-3*Number(!!cur.meta[1]&&cur.meta[1]===base.meta[1]);
    const prev=byModel.get(cur.model);
    if(!prev||prev.cost>cost)byModel.set(cur.model,{p:i,cost});
  }
  return Array.from(byModel.values()).sort((a,b)=>a.cost-b.cost).filter(r=>r.cost<72).slice(0,6).map(r=>r.p);
}
function search({rgba,aspect,reference,filter}){
  const q=grid(rgba);
  if(q.sd<6||q.energy<1.55)return {state:'unclear'};
  const full=distinct(wholeCandidates(q,aspect).map(m=>check(q,{...m,x:0,y:0,w:W,h:H})));
  let hit=verified(full,false)?full[0]:null;
  let mode='whole';
  // Several listings can use a single photograph. A shared outfit never
  // decides between e.g. the skirt and the complete set on its own.
  if(!hit && full[0]?.cost<14 && full[0].corr>.97 && full[0].edge>.78){
    const tied=full.filter(m=>m.cost-full[0].cost<=2 && m.corr>.97 && m.edge>.78);
    if(tied.length>1){
      const candidates=tied.filter(m=>allowed(items[m.p],filter));
      if(!candidates.length)return {state:'conflict'};
      const families=new Set(candidates.map(m=>items[m.p].family));
      if(families.size>1)return {state:'ambiguous',families:[...families]};
      const primary=candidates.filter(m=>m.ref===photos[covers[m.p]]);
      if(candidates.length===1)hit=candidates[0];
      else if(primary.length===1 && candidates.every(m=>items[m.p].model===items[primary[0].p].model))hit=primary[0];
      else return {state:'unmatched'};
    }
  }
  if(!hit && reference){
    if(!reference.id)return {state:'unmatched'};
    const p=items.findIndex(o=>o.id===reference.id);
    if(p>=0){hit={p};mode='showroom';}
  }
  if(!hit){
    const partial=regions(q,aspect);
    if(!verified(partial,true))return {state:'unmatched'};
    hit=partial[0];mode='part';
  }
  if(!allowed(items[hit.p],filter))return {state:'conflict'};
  return {state:'match',p:hit.p,mode,more:related(hit.p)};
}
self.onmessage=({data})=>{
  try{
    if(data.task==='init'){init(data);self.postMessage({state:'ready'});}
    else self.postMessage({token:data.token,...search(data)});
  }catch{ self.postMessage({token:data.token,state:'error'}); }
};
