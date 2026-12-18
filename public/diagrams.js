// Only loaded when a Mermaid block approaches the viewport. No transcript
// content leaves the browser, and generated markup never enters the page DOM.
importScripts('/assets/vendor/mermaid.min.js');
mermaid.initialize({startOnLoad:false, securityLevel:'strict', theme:'dark', fontFamily:'system-ui, sans-serif', fontSize:14});

self.onmessage=async ({data:{id,source}})=>{
  try{
    const {svg,width,height,diagramType}=await mermaid.render('diagram',source);
    const src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
    self.postMessage({id,src,width,height,diagramType});
  }catch(error){
    self.postMessage({id,error:error.message});
  }
};
