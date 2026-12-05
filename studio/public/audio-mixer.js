(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.LumaAudio=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  function create(context,onEnded=()=>{}){
    const destination=context.createMediaStreamDestination(),monitor=context.createGain();monitor.gain.value=0;monitor.connect(context.destination);
    // Keep a silent signal feeding the shared track even before the first input is added.
    const silence=context.createConstantSource();silence.offset.value=0;silence.connect(destination);silence.start();
    const sources=new Map();let nextId=0;
    function add(name,input,kind,cleanup=()=>{}){
      const gain=context.createGain(),analyser=context.createAnalyser();analyser.fftSize=256;analyser.smoothingTimeConstant=.7;
      input.connect(gain);gain.connect(analyser);analyser.connect(destination);analyser.connect(monitor);
      const item={id:String(++nextId),name:String(name).slice(0,100),kind,input,gain,analyser,cleanup,volume:.8,muted:false};gain.gain.value=.8;sources.set(item.id,item);return item;
    }
    function addStream(name,stream,kind='input'){
      if(!stream.getAudioTracks().some(t=>t.readyState!=='ended'))throw new Error('Аудиодорожка недоступна.');
      const item=add(name,context.createMediaStreamSource(stream),kind,()=>stream.getTracks().forEach(t=>t.stop()));
      for(const track of kind==='system'?stream.getTracks():stream.getAudioTracks())track.addEventListener('ended',()=>{if(sources.has(item.id)){remove(item.id);onEnded(item);}});
      return item;
    }
    function addElement(name,element,cleanup){return add(name,context.createMediaElementSource(element),'music',cleanup);}
    function remove(id){const item=sources.get(id);if(!item)return;sources.delete(id);item.input.disconnect();item.gain.disconnect();item.analyser.disconnect();item.cleanup();}
    function setVolume(id,value){const item=sources.get(id);if(!item)return;item.volume=Math.max(0,Math.min(1,Number(value)||0));item.gain.gain.value=item.muted?0:item.volume;}
    function setMuted(id,muted){const item=sources.get(id);if(!item)return;item.muted=!!muted;item.gain.gain.value=item.muted?0:item.volume;}
    function setMonitor(enabled){monitor.gain.value=enabled?1:0;}
    function spectrum(id,count=16){const item=sources.get(id);if(!item||item.muted||item.volume===0)return Array(count).fill(0);const bins=new Uint8Array(item.analyser.frequencyBinCount);item.analyser.getByteFrequencyData(bins);const result=[];for(let i=0;i<count;i++){const start=Math.floor(i*bins.length/count),end=Math.floor((i+1)*bins.length/count);let sum=0;for(let j=start;j<end;j++)sum+=bins[j];result.push(sum/Math.max(1,end-start)/255);}return result;}
    return {context,destination,sources,addStream,addElement,remove,setVolume,setMuted,setMonitor,spectrum};
  }
  return {create};
});
