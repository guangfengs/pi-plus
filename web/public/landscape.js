// A tiny pixel panorama, drawn once at its native resolution.
export function drawLandscape(canvas) {
  const c = canvas.getContext("2d");
  let seed = 163;
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  function rect(x,y,w,h,color) {
    c.fillStyle = color;
    c.fillRect(Math.round(x),Math.round(y),w,h);
  }
  const pale = "#f6e4c8", pine = "#66775c";
  for(let y=-12;y<=12;y++){
    const r=Math.round(Math.sqrt(150-y*y));
    rect(212-r,21+y,r*2,1,y<4?"#ffca82":"#ffb76b");
  }
  for(const [x,y,n] of [[66,20,1],[105,11,.6],[230,26,1],[183,17,.55],[40,33,.5]]){
    for(const [dx,dy,w,h] of [[0,0,44,1],[5,-2,30,2],[11,-4,18,2],[16,-6,9,2],[-5,3,19,1]]){
      rect(x+dx*n,y+dy*n,Math.ceil(w*n),h,pale);
    }
  }
  for(const [x,y] of [[122,25],[131,21],[188,9]]) {
    rect(x,y,2,1,pine);rect(x+2,y+1,2,1,pine);rect(x+4,y,2,1,pine);
  }
  function tree(x,y,h,color) {
    rect(x,y-h,1,h,color);
    for(let k=2;k<h-2;k++){
      const r=Math.floor(k*.21+(k%5)*.45);
      rect(x-r,y-h+k,2*r+1,1,color);
    }
  }
  function ridge(points,color,trees) {
    let noise=0;
    for(let i=1;i<points.length;i++){
      const [a,b]=points[i-1], [u,v]=points[i];
      for(let x=a;x<u;x++){
        noise=noise*.82+rnd()*1.6-.8;
        const y=Math.round(b+(v-b)*(x-a)/(u-a)+noise);
        rect(x,y,1,69-y,color);
        if(trees && rnd()<.18) tree(x,y+2,Math.round(3+rnd()*trees),color);
      }
    }
  }
  ridge([[0,56],[48,37],[61,42],[88,26],[113,43],[129,35],[158,51],[200,36],[215,40],[245,30],[299,55],[320,50]],"#e1e5d8");
  ridge([[0,49],[62,40],[89,48],[111,39],[150,55],[191,48],[226,35],[280,48],[320,46]],"#c3d2bf",4);
  ridge([[0,56],[73,47],[131,60],[192,60],[257,44],[320,56]],"#9faf91",8);
  rect(0,57,320,15,"#e1e9dc");
  for(let i=0;i<95;i++)rect(40+rnd()*240,57+rnd()*10,1+Math.round(rnd()*8),1,i%2?"#b8cbbd":"#fff9e8");
  for(const [x,h] of [[69,21],[82,34],[91,24],[100,15],[226,21],[237,31],[247,18],[264,23]])tree(x,65,h,pine);
  for(let x=0;x<320;x++){
    const y=Math.round(65-5*Math.cos((x-160)/24)+rnd()*2);
    rect(x,y,1,73-y,"#899956");
    rect(x,y,1,2,"#c3ca78");
    if(rnd()<.3)rect(x,y-2,1,3,pine);
    if(rnd()<.1)rect(x,y-3,2,2,rnd()<.5?"#ff9152":"#ffdb7a");
  }
  rect(139,62,46,2,pine);
  // Headphones and a hinged laptop.
  rect(147,26,22,3,"#3b3832");rect(144,29,28,4,"#3b3832");
  rect(141,33,34,15,"#3b3832");rect(145,32,26,9,"#fff5dc");
  const sprite = new Image();
  sprite.onload = () => {
    c.imageSmoothingEnabled=false;
    c.drawImage(sprite,138,31,40,32);
    for(const x of [137,173]){
      rect(x,40,6,12,"#383630");rect(x+1,42,3,8,"#625950");
    }
    rect(154,61,30,2,"#423e38");
    for(let i=0;i<13;i++)rect(164-Math.floor(i/4),48+i,23,1,"#494945");
    rect(166,49,20,1,"#8b887d");
    rect(173,53,2,5,"#fff6df");rect(171,54,6,2,"#fff6df");
  };
  sprite.src="/pi.svg";
}
