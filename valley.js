// Draw the valley once at pixel resolution, then let CSS scale it.
const canvas = document.querySelector('canvas');
const ctx = canvas.getContext('2d');
let seed = 736;
function random(limit) {
  seed = seed * 16807 % 2147483647;
  return Math.floor(seed / 2147483647 * limit);
}
function box(x,y,w,h,color) {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x),Math.round(y),w,h);
}
function fade(top,bottom,colors) {
  const fill = ctx.createLinearGradient(0,top,0,bottom);
  colors.forEach((c,i)=>fill.addColorStop(i/(colors.length-1),c));
  return fill;
}
function glow(x,y,r,color) {
  const fill = ctx.createRadialGradient(x,y,0,x,y,r);
  fill.addColorStop(0,color);
  fill.addColorStop(1,'transparent');
  box(x-r,y-r,2*r,2*r,fill);
}
box(0,0,480,200,fade(0,144,['#0b1534','#274778','#5687a4','#ffad80']));
for(let i=0;i<370;i++) {
  const x=random(480), y=random(90);
  box(x,y,1,1,random(4)?'#b0dfff66':'#effeff');
  if(!random(19)) {
    box(x-1,y,3,1,'#a3eeff99');
    box(x,y-1,1,3,'#a3eeff99');
  }
}
glow(404,39,48,'#9deaff9c');
for(let y=-12;y<=12;y++) {
  const extent=Math.round(Math.sqrt(150-y*y));
  box(404-extent,39+y,extent*2+1,1,'#d6fcff');
}
for(let i=0;i<52;i++) {
  const x=random(480),y=40+random(60);
  box(x,y,random(39)+6,1,'#bad7ff36');
  box(x+6,y-2,random(23),2,'#98caff23');
}
function pine(x,y,h,color) {
  box(x-1,y-h,2,h,color);
  for(let j=1;j<6;j++) {
    const width=Math.ceil(h*(j+3)/46);
    const base=y-h+Math.floor(h*j/7);
    box(x-width,base,2*width+1,Math.ceil(h/9),color);
    box(x-width-1,base+Math.ceil(h/10),width*2+3,2,color);
  }
}
for(let layer=0;layer<3;layer++) {
  const color=['#38517a','#203d61','#102c47'][layer];
  let noise=0;
  for(let x=0;x<480;x+=2) {
    noise=noise*.85+random(5)-2;
    const y=Math.round(96+layer*19+noise+14*Math.sin(x/23+layer*2)+6*Math.cos(x/9));
    box(x,y,2,170-y,color);
    if(layer && !random(3)) pine(x,y+3,random(6)+layer*4,color);
  }
}
box(0,160,480,40,fade(160,200,['#356881','#102340','#091323']));
for(let i=0;i<600;i++) box(random(480),160+random(37),random(11)+1,1,'#74e3ff26');
for(let i=0;i<120;i++) box(289+random(119),163+random(25),random(6)+1,1,random(2)?'#ffb25f66':'#42fbde77');
for(let x=222;x<480;x+=6) {
  const y=151+random(5);
  box(x,y,6,9+random(4),'#091629');
  box(x,y,6,2,'#26736d');
  box(x,y,5,1,'#4ba881');
  if(x<292 || x>407) pine(x,y+1,random(35)+10,'#0a2031');
}
function stack(x,y,w) {
  for(let i=0;i<32;i++) {
    const size=3+Math.floor(i/3);
    box(x+1+i+random(5),y-i-random(5),size,size,'#9eb5d324');
  }
  box(x,y,w,125-y,'#091329');
  box(x+1,y,w-3,125-y,'#633c4c');
  box(x+1,y,2,125-y,'#c46747');
  for(let j=y;j<114;j+=10) {
    box(x-1,j,w+2,3,'#182139');
    box(x-1,j,w+2,1,'#7c7785');
  }
  box(x,y-1,w,1,'#ffbd63');
  glow(x+3,y,8,'#ff712f88');
}
stack(310,62,8);
stack(324,47,10);
stack(368,73,7);
function hall(x,y,w,height) {
  box(x,y,w,height,'#091329');
  box(x+2,y+4,w-5,height-4,'#2b3a50');
  for(let j=y+4;j<y+height-3;j+=3) {
    for(let i=x+2;i<x+w-6;i+=5) box(i+random(2),j,4,2,random(2)?'#35465c':'#22334e');
  }
  for(let j=y+8;j<y+height-6;j+=13) {
    box(x+2,j-2,w-4,10,'#121b32');
    for(let i=x+5;i<x+w-5;i+=6) {
      const lit=random(5);
      box(i,j,4,6,lit?'#e37534':'#364960');
      if(lit) {
        box(i,j+2,4,3,'#ffda78');
        glow(i+2,j+3,9,'#ff813e77');
      }
      box(i,j+3,4,1,'#803f34');
    }
  }
  box(x-2,y,w+4,4,'#101c32');
  box(x-2,y,w+4,1,'#85a2ad');
  box(x-2,y+2,w+4,1,'#aa6045');
  for(let i=x;i<x+w;i+=w-3) {
    box(i,y+4,3,height-4,'#111b30');
    box(i,y+4,1,height-4,'#775260');
  }
}
hall(302,86,47,67);
hall(340,97,44,56);
hall(280,114,52,40);
hall(368,122,39,32);
function pipe(x,y,w,h) {
  for(const [offset,color] of ['#110f25','#ffac54','#ad4e32','#492738'].entries()) {
    box(x+offset,y+offset,w-offset,1,color);
    box(x+offset,y+offset,1,h-offset,color);
  }
  for(let i=7;i<w;i+=12) box(x+i,y-1,2,6,'#192437');
  for(let i=8;i<h;i+=11) box(x-1,y+i,6,2,'#293847');
}
pipe(293,94,17,60);
pipe(337,72,14,80);
pipe(379,108,19,45);
pipe(311,135,82,19);
for(const x of [348,363]) {
  const y=x===348?77:91;
  box(x,y,13,154-y,'#101c31');
  box(x+2,y+2,9,149-y,'#14727c');
  box(x+4,y+2,4,148-y,'#46eabf');
  box(x+4,y+2,1,148-y,'#c0ffdf');
  for(let j=y;j<152;j+=14) {
    box(x-1,j,15,4,'#0b2033');
    box(x,j,13,1,'#658995');
    glow(x+6,j+8,15,'#2fffd947');
  }
}
for(const x of [287,301,386]) {
  box(x,141,12,13,'#111627');
  box(x+2,144,8,6,'#ff6427');
  box(x+3,147,6,3,'#ffef83');
  glow(x+6,148,13,'#ff762099');
}
for(const x of [263,418,456]) {
  box(x,111,2,44,'#0e1829');
  box(x-4,114,10,2,'#101728');
  box(x-3,116,2,3,'#ffed9e');
  glow(x-2,118,10,'#ff943977');
}
for(const [x,w] of [[231,32],[263,32],[397,21],[418,38]]) {
  for(let i=0;i<w;i++) box(x+i,114+6*Math.sin(Math.PI*i/w),1,1,'#10182c');
}
for(let x=0;x<480;x+=4) {
  if(x<247 || x>430) pine(x,204,random(55)+27,'#071321');
  box(x,194-random(6),4,13,'#071321');
}
