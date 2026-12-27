// Content sniffing: never trust the browser-supplied MIME type — check the file's real signature (magic bytes).
export const IMAGE_MIME=new Set(['image/jpeg','image/png','image/webp','image/gif']);
export const VIDEO_MIME=new Set(['video/mp4','video/webm','video/quicktime']);
const eq=(b,off,str)=>b.length>=off+str.length&&b.subarray(off,off+str.length).toString('latin1')===str;
export function imageType(b){
  if(b.length>=3&&b[0]===0xFF&&b[1]===0xD8&&b[2]===0xFF)return 'jpg';
  if(b.length>=8&&b[0]===0x89&&eq(b,1,'PNG')&&b[4]===0x0D&&b[5]===0x0A&&b[6]===0x1A&&b[7]===0x0A)return 'png';
  if(eq(b,0,'GIF87a')||eq(b,0,'GIF89a'))return 'gif';
  if(eq(b,0,'RIFF')&&eq(b,8,'WEBP'))return 'webp';
  return null;
}
export function videoType(b){
  if(eq(b,4,'ftyp'))return eq(b,8,'qt')?'mov':'mp4';
  if(b.length>=4&&b[0]===0x1A&&b[1]===0x45&&b[2]===0xDF&&b[3]===0xA3)return 'webm';
  return null;
}
