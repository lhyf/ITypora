void (async()=>{
  const status=(message)=>window.__TAURI_INTERNALS__.invoke('rpc',{operation:'smoke',payload:message});
  const delay=()=>new Promise(resolve=>setTimeout(resolve,100));
  const wait=async callback=>{
    for(let i=0;i<160;i++){if(callback())return;await delay();}
    throw new Error('Timeout: '+callback.toString());
  };
  try{
    const title=()=>document.querySelector('#write h1')?.textContent;
    await wait(()=>title());
    if(document.querySelector('#document-name').textContent==='Window.md'){
      if(!title().includes('Independent'))throw new Error('Second window content mismatch');
    }else{
      for (const mode of ['ir','wysiwyg']) {
        if (mode==='wysiwyg') await window.desktop.preferencesCommand('save',{mode});
        await wait(()=>document.querySelector('.vditor-'+mode+' #write h2'));
        const link=document.querySelector('#write .vditor-ir__link, #write a');
        document.querySelector('#write').scrollTop=0;
        link.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true,metaKey:true}));
        await wait(()=>document.querySelector('#write h2').getBoundingClientRect().top<innerHeight);
        await window.desktop.save();
      }
      await window.desktop.preferencesCommand('save',{theme:'night'});
      await wait(()=>document.documentElement.dataset.theme==='night');
      for(const kind of ['html','pdf']){
        const button=document.createElement('button');
        button.dataset.action='export-'+kind;
        document.body.append(button);
        button.click();
        button.remove();
        await wait(()=>document.querySelector('#toast').textContent.endsWith('export.'+kind));
      }
      await window.__TAURI_INTERNALS__.invoke('rpc',{operation:'smoke-open',payload:null});
    }
    await status('ok');
  }catch(error){await status(String(error)+' '+error.stack);}
})();
