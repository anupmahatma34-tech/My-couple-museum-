// Quiz authority. The HOST builds the questions; nothing is built in. Messages: quiz:sync | quiz:play {items} | quiz:replay | quiz:answer {choice}.
// Runs on the server (ws), or on the host's phone (p2p) / lowest-id player (artifact). A 1-question list = a "live question".
export const T={answer:20000,reveal:4500};
const send=(c,m)=>c.readyState===1&&c.send(JSON.stringify({type:'quiz:state',from:'server',data:m}));
const pub=(room,z)=>{const cq=(z.state==='question'||z.state==='reveal')&&z.list[z.q];return {state:z.state,q:z.q,total:z.list.length,endsAt:z.endsAt,span:z.span,now:Date.now(),score:z.score,
  cur:cq?{q:cq.q,o:cq.o,kind:cq.kind}:null,answered:Object.fromEntries(Object.keys(z.answers).map(k=>[k,true])),players:[...room.clients].map(c=>c.pid),reveal:z.reveal}};
const bcast=(room,z)=>{const m=pub(room,z);room.clients.forEach(c=>send(c,m))};
export const validate=items=>(Array.isArray(items)?items:[]).slice(0,30).map(d=>{if(!d||!d.q)return null;const o=(Array.isArray(d.o)?d.o:[]).map(x=>String(x).slice(0,60)).filter(Boolean).slice(0,4);if(o.length<2)return null;
  const fact=Number.isInteger(d.answer)&&d.answer>=0&&d.answer<o.length;return {q:String(d.q).slice(0,140),o,kind:fact?'fact':'match',answer:fact?d.answer:null}}).filter(Boolean);
function ask(room,z){z.q++;
  if(z.q>=z.list.length){Object.assign(z,{state:z.list.length===1?'idle':'done',endsAt:0,span:0,reveal:null,answers:{}});return bcast(room,z)}
  Object.assign(z,{state:'question',answers:{},reveal:null,endsAt:Date.now()+T.answer,span:T.answer});bcast(room,z);z.timer=setTimeout(()=>reveal(room,z),T.answer)}
function reveal(room,z){clearTimeout(z.timer);if(z.state!=='question')return;
  const Q=z.list[z.q],ids=[...room.clients].map(c=>c.pid),ch=z.answers,all=ids.length>=2&&ids.every(p=>p in ch);
  const matched=all&&new Set(ids.map(p=>ch[p])).size===1,fact=all&&ids.every(p=>ch[p]===Q.answer),point=Q.kind==='fact'?fact:matched;if(point)z.score++;
  Object.assign(z,{state:'reveal',endsAt:Date.now()+T.reveal,span:T.reveal,reveal:{choices:{...ch},correct:Q.kind==='fact'?Q.answer:null,matched,point:point?1:0,kind:Q.kind}});bcast(room,z);z.timer=setTimeout(()=>ask(room,z),T.reveal)}
export function handleQuiz(room,ws,msg){
  const z=room.quiz||(room.quiz={state:'idle',q:-1,list:[],score:0,answers:{},endsAt:0,span:0,reveal:null,timer:null});
  if(msg.type==='quiz:sync')return send(ws,pub(room,z));
  const busy=z.state==='question'||z.state==='reveal',hostOnly=room.hk&&!ws.isHost;
  if(msg.type==='quiz:play'||msg.type==='quiz:replay'){if(hostOnly||busy)return;
    if(msg.type==='quiz:play'){const l=validate(msg.data&&msg.data.items);if(!l.length)return;z.list=l}if(!z.list.length)return;
    clearTimeout(z.timer);Object.assign(z,{q:-1,score:0});return ask(room,z)}
  if(msg.type==='quiz:answer'&&z.state==='question'){const c=msg.data&&msg.data.choice;if(![0,1,2,3].includes(c)||ws.pid in z.answers)return;
    z.answers[ws.pid]=c;bcast(room,z);if([...room.clients].every(x=>x.pid in z.answers))reveal(room,z)}}
export const quizStop=room=>{if(room.quiz)clearTimeout(room.quiz.timer)};
