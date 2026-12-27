// Couple Museum server — Express + Socket.io + multer.
//  • Rooms with Host/Guest roles (host = whoever holds the room's secret token; everyone else is a view-only guest)
//  • Realtime relay: movement, chat, emotes, quiz (server-authoritative), radio
//  • Host-only image uploads (per photo frame) + video uploads, saved under /uploads and persisted in data/rooms.json
//  • Videos are streamed by URL (HTTP Range supported); play/pause/seek are synced to everyone through the server clock
import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import multer from 'multer';
import {Server} from 'socket.io';
import {fileURLToPath} from 'url';
import {handleQuiz,quizStop} from './quiz-core.js';
import {IMAGE_MIME,VIDEO_MIME,imageType,videoType} from './sniff.js';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const env=(k,d)=>(process.env[k]!==undefined&&process.env[k]!==''?process.env[k]:d);
const PORT=+env('PORT',3000);
const UPLOAD_DIR=path.resolve(env('UPLOAD_DIR',path.join(__dirname,'uploads')));
const DATA_FILE=path.resolve(env('DATA_FILE',path.join(__dirname,'data','rooms.json')));
const MAX_IMAGE=+env('MAX_IMAGE_MB',8)*1024*1024;
const MAX_VIDEO=+env('MAX_VIDEO_MB',100)*1024*1024;
const MAX_VIDEOS=+env('MAX_VIDEOS_PER_ROOM',6);
const MAX_PLAYERS=+env('MAX_PLAYERS',4);
const SLOTS=14, ROOM_TTL=30*24*3600*1000, ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
fs.mkdirSync(UPLOAD_DIR,{recursive:true});fs.mkdirSync(path.dirname(DATA_FILE),{recursive:true});

// ---------------- rooms (in memory + JSON persistence) ----------------
const rooms=new Map();
const sha=t=>crypto.createHash('sha256').update(String(t)).digest('hex');
const okToken=(r,t)=>{if(!r||!t)return false;const a=Buffer.from(sha(t)),b=Buffer.from(r.tokenHash);return a.length===b.length&&crypto.timingSafeEqual(a,b)};
const hydrate=r=>({id:r.id,tokenHash:r.tokenHash,created:r.created||Date.now(),touched:r.touched||Date.now(),photos:r.photos||{},videos:r.videos||[],player:r.player||null,
  players:new Map(),clients:new Set(),chat:[],quiz:null,hk:'1'});   // hk truthy => quiz-core only lets the host start quizzes
try{for(const r of JSON.parse(fs.readFileSync(DATA_FILE,'utf8')))rooms.set(r.id,hydrate(r))}catch(e){}
let saveTimer;
const save=()=>{clearTimeout(saveTimer);saveTimer=setTimeout(()=>{
  const out=[...rooms.values()].map(r=>({id:r.id,tokenHash:r.tokenHash,created:r.created,touched:r.touched,photos:r.photos,videos:r.videos,player:r.player}));
  const tmp=DATA_FILE+'.tmp';fs.writeFile(tmp,JSON.stringify(out),err=>{if(!err)fs.rename(tmp,DATA_FILE,()=>{})})},400)};
const newId=()=>{let s;do{s=Array.from({length:6},()=>ALPHABET[crypto.randomInt(ALPHABET.length)]).join('')}while(rooms.has(s));return s};
const slotNum=v=>{const n=Number(v);return Number.isInteger(n)&&n>=0&&n<SLOTS?n:null};
const fileOf=url=>{const f=path.resolve(UPLOAD_DIR,String(url).replace(/^\/uploads\//,''));return f.startsWith(UPLOAD_DIR+path.sep)?f:null};
const removeFile=url=>{const f=fileOf(url);if(f)fs.unlink(f,()=>{})};
setInterval(()=>{const now=Date.now();for(const [id,r] of rooms)if(!r.players.size&&now-r.touched>ROOM_TTL){fs.rm(path.join(UPLOAD_DIR,id),{recursive:true,force:true},()=>{});rooms.delete(id)}save()},3600*1000).unref();

// ---------------- HTTP ----------------
const app=express();
app.disable('x-powered-by');
app.use(express.json({limit:'20kb'}));
const created=new Map();   // tiny per-IP limit on room creation
app.post('/api/rooms',(req,res)=>{
  const ip=req.ip,now=Date.now(),list=(created.get(ip)||[]).filter(t=>now-t<3600e3);
  if(list.length>=20)return res.status(429).json({error:'Too many rooms created, try again later'});
  list.push(now);created.set(ip,list);
  const token=crypto.randomBytes(18).toString('hex'),id=newId();
  rooms.set(id,hydrate({id,tokenHash:sha(token)}));save();
  res.json({roomId:id,token});                       // the token is the host's secret — only returned once, stored in the host's browser
});
app.get('/api/rooms/:id',(req,res)=>{const r=rooms.get(String(req.params.id).toUpperCase());res.status(r?200:404).json({ok:!!r,players:r?r.players.size:0})});
app.get('/healthz',(req,res)=>res.send('ok'));

const hostOnly=(req,res,next)=>{
  const r=rooms.get(String(req.params.id).toUpperCase());
  if(!r)return res.status(404).json({error:'Room not found'});
  if(!okToken(r,req.get('x-host-token')))return res.status(403).json({error:'Only the host can do this'});
  req.room=r;r.touched=Date.now();next();
};
// multer: disk storage in /uploads/<roomId>, size limit, MIME allow-list, then a magic-byte check on the saved file
function receive(kind){
  const image=kind==='image',mw=multer({
    storage:multer.diskStorage({
      destination:(req,f,cb)=>{const d=path.join(UPLOAD_DIR,req.room.id);fs.mkdirSync(d,{recursive:true});cb(null,d)},
      filename:(req,f,cb)=>cb(null,crypto.randomBytes(12).toString('hex')+'.tmp')}),
    limits:{fileSize:image?MAX_IMAGE:MAX_VIDEO,files:1,fields:4},
    fileFilter:(req,f,cb)=>{const ok=(image?IMAGE_MIME:VIDEO_MIME).has(f.mimetype);cb(ok?null:Object.assign(new Error(`Unsupported type "${f.mimetype}". Allowed: ${[...(image?IMAGE_MIME:VIDEO_MIME)].join(', ')}`),{code:'BAD_MIME'}),ok)}
  }).single('file');
  return (req,res,next)=>mw(req,res,err=>{
    if(err){const lim=err.code==='LIMIT_FILE_SIZE';return res.status(lim?413:err.code==='BAD_MIME'?415:400).json({error:lim?`File too large (max ${Math.round((image?MAX_IMAGE:MAX_VIDEO)/1048576)} MB)`:err.message})}
    if(!req.file)return res.status(400).json({error:'No file received (field name must be "file")'});
    const head=Buffer.alloc(16);let fd;try{fd=fs.openSync(req.file.path,'r');fs.readSync(fd,head,0,16,0)}finally{if(fd!==undefined)fs.closeSync(fd)}
    const ext=(image?imageType:videoType)(head);
    if(!ext){fs.unlink(req.file.path,()=>{});return res.status(415).json({error:'The file content does not match an allowed '+kind+' type'})}
    const final=req.file.path.replace(/\.tmp$/,'.'+ext);fs.renameSync(req.file.path,final);
    req.saved={name:path.basename(final),ext,size:req.file.size,original:req.file.originalname||''};next();
  });
}
// Host-only: upload an image into photo frame <slot> (replaces the previous one). Saved to /uploads, synced live to everyone.
app.post('/api/rooms/:id/photos/:slot',hostOnly,(req,res,next)=>{const s=slotNum(req.params.slot);if(s===null)return res.status(400).json({error:'Bad slot'});req.slot=s;next()},receive('image'),(req,res)=>{
  const r=req.room,old=r.photos[req.slot],url=`/uploads/${r.id}/${req.saved.name}`;
  if(old)removeFile(old.url);
  r.photos[req.slot]={url,caption:old?old.caption:'',date:old?old.date:''};
  io.to(r.id).emit('photo',{slot:req.slot,...r.photos[req.slot]});save();res.json({slot:req.slot,url});
});
// Host-only: upload a video (kept in the room's playlist)
app.post('/api/rooms/:id/videos',hostOnly,(req,res,next)=>{if(req.room.videos.length>=MAX_VIDEOS)return res.status(409).json({error:`Limit reached: ${MAX_VIDEOS} videos per room. Delete one first.`});next()},receive('video'),(req,res)=>{
  const r=req.room,name=req.saved.original.replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N} _.-]/gu,'').trim().slice(0,40)||'Video';
  const v={id:crypto.randomBytes(5).toString('hex'),name,url:`/uploads/${r.id}/${req.saved.name}`,size:req.saved.size};
  r.videos.push(v);io.to(r.id).emit('videos',{videos:r.videos});save();res.json(v);
});
app.delete('/api/rooms/:id/videos/:vid',hostOnly,(req,res)=>{
  const r=req.room,i=r.videos.findIndex(v=>v.id===req.params.vid);if(i<0)return res.status(404).json({error:'Video not found'});
  const [v]=r.videos.splice(i,1);removeFile(v.url);
  if(r.player&&r.player.id===v.id){r.player=null;io.to(r.id).emit('video:state',{player:null,serverNow:Date.now()})}
  io.to(r.id).emit('videos',{videos:r.videos});save();res.json({ok:true});
});
// Uploaded media, streamed by URL. express.static serves Range requests, so seeking works without downloading the whole file.
app.use('/uploads',express.static(UPLOAD_DIR,{maxAge:'7d',immutable:true,index:false,dotfiles:'deny',setHeaders:res=>res.setHeader('X-Content-Type-Options','nosniff')}));
app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'index.html')));   // only the game page is public; server code is not exposed
app.use((err,req,res,next)=>{console.error(err);res.status(err.status||500).json({error:'Server error'})});

// ---------------- realtime ----------------
const server=http.createServer(app);
const io=new Server(server,{maxHttpBufferSize:1e6});
const HOST_ONLY_MSG=/^(radio:(?!req)|cinema:)/;
io.use((socket,next)=>{
  const a=socket.handshake.auth||{},r=rooms.get(String(a.roomId||'').toUpperCase()),pid=String(a.pid||'');
  if(!r)return next(new Error('Room not found'));
  if(!/^[a-z0-9]{4,12}$/.test(pid))return next(new Error('Bad player id'));
  if(r.players.size>=MAX_PLAYERS)return next(new Error('Room is full'));
  socket.data={r,pid,host:okToken(r,a.token),name:String(a.name||'Player').slice(0,12),kind:a.kind==='girl'?'girl':'boy'};next();
});
io.on('connection',socket=>{
  const {r,pid,host,name,kind}=socket.data,me={id:pid,role:host?'host':'guest',name,kind,sid:socket.id};
  socket.join(r.id);r.players.set(socket.id,me);r.touched=Date.now();
  const qc={pid,isHost:host,readyState:1,send:s=>socket.emit('msg',{from:'server',type:'quiz:state',data:JSON.parse(s).data})};r.clients.add(qc);
  socket.emit('init',{you:{id:pid,role:me.role},roomId:r.id,serverNow:Date.now(),photos:r.photos,videos:r.videos,player:r.player,chat:r.chat,
    players:[...r.players.values()].filter(p=>p.sid!==socket.id).map(({id,role,name,kind})=>({id,role,name,kind}))});
  socket.to(r.id).emit('peer:join',{id:pid,role:me.role,name,kind});

  let n=0;const reset=setInterval(()=>{n=0},1000);
  socket.on('msg',m=>{                                    // generic relay: movement ("state"), chat, emotes, typing, radio ...
    if(!m||typeof m.type!=='string'||m.type.length>40||++n>150)return;
    if(JSON.stringify(m.data===undefined?null:m.data).length>20000)return;
    if(m.type.startsWith('quiz:')){handleQuiz(r,qc,{type:m.type,data:m.data});return}   // server-authoritative quiz
    if(HOST_ONLY_MSG.test(m.type)&&me.role!=='host')return;                           // guests are view-only for shared media controls
    if(m.type==='chat'&&m.data&&typeof m.data.text==='string'){r.chat.push({data:{id:m.data.id,name:me.name,text:m.data.text.slice(0,120)}});if(r.chat.length>30)r.chat.shift()}
    socket.to(r.id).emit('msg',{from:pid,type:m.type,data:m.data});
  });
  // ---- host-only controls (server checks the role, not the client) ----
  const hostOn=(ev,fn)=>socket.on(ev,d=>{if(me.role!=='host'||!d||typeof d!=='object')return;fn(d)});
  const num=v=>Math.max(0,Math.min(1e6,Number(v)||0));
  const pushPlayer=(persist=true)=>{io.to(r.id).emit('video:state',{player:r.player,serverNow:Date.now()});if(persist)save()};
  hostOn('host:photo-meta',d=>{const s=slotNum(d.slot);if(s===null||!r.photos[s])return;r.photos[s].caption=String(d.caption||'').slice(0,80);r.photos[s].date=String(d.date||'').slice(0,20);io.to(r.id).emit('photo',{slot:s,...r.photos[s]});save()});
  hostOn('host:photo-clear',d=>{const s=slotNum(d.slot);if(s===null||!r.photos[s])return;removeFile(r.photos[s].url);delete r.photos[s];io.to(r.id).emit('photo',{slot:s,url:'',caption:'',date:''});save()});
  hostOn('video:select',d=>{const v=r.videos.find(x=>x.id===d.id);if(!v)return;r.player={id:v.id,playing:false,time:0,at:Date.now()};pushPlayer()});
  hostOn('video:play',d=>{if(!r.player)return;r.player={...r.player,playing:true,time:num(d.time),at:Date.now()};pushPlayer()});
  hostOn('video:pause',d=>{if(!r.player)return;r.player={...r.player,playing:false,time:num(d.time),at:Date.now()};pushPlayer()});
  hostOn('video:seek',d=>{if(!r.player)return;r.player={...r.player,time:num(d.time),at:Date.now()};pushPlayer()});
  hostOn('video:tick',d=>{if(r.player&&r.player.playing){r.player.time=num(d.time);r.player.at=Date.now();pushPlayer(false)}});   // drift correction heartbeat
  hostOn('video:stop',()=>{r.player=null;pushPlayer()});

  socket.on('disconnect',()=>{clearInterval(reset);r.players.delete(socket.id);r.clients.delete(qc);r.touched=Date.now();socket.to(r.id).emit('peer:leave',{id:pid});if(!r.players.size)quizStop(r);save()});
});
server.listen(PORT,()=>console.log(`Couple Museum running on http://localhost:${PORT}  (uploads: ${UPLOAD_DIR})`));
