const fs = require('fs/promises');
// One bounded, ordered recording per window. Paths are chosen in the native save dialog.
function createRecordingStore({open=fs.open}={}) {
  const sessions=new Map();
  async function start(owner,path){
    if(sessions.has(owner))throw Error('Запись уже открыта.');
    const session={file:null,bytes:0,opening:open(path,'w')};sessions.set(owner,session);
    try{session.file=await session.opening;}catch(error){if(sessions.get(owner)===session)sessions.delete(owner);throw error;}
  }
  async function append(owner,data){
    const session=sessions.get(owner);if(!session)throw Error('Запись не открыта.');
    await session.opening;const chunk=Buffer.from(data);if(!chunk.length || chunk.length>8*1024*1024)throw Error('Недопустимый размер фрагмента записи.');
    await session.file.writeFile(chunk);session.bytes+=chunk.length;
  }
  async function finish(owner){
    const session=sessions.get(owner);if(!session)throw Error('Запись не открыта.');sessions.delete(owner);
    const file=await session.opening;try{await file.sync();}finally{await file.close();}return session.bytes;
  }
  async function abort(owner){const session=sessions.get(owner);if(!session)return;sessions.delete(owner);try{const file=await session.opening;await file.close();}catch{}}
  return {start,append,finish,abort};
}
module.exports={createRecordingStore};
