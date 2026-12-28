export function videoOrder(algorithms){
  const list=document.getElementById('order-list');
  const key='hascii.sortOrder';
  let drag;
  function refresh(){
    for(const item of list.children){
      item.querySelector('button:first-of-type').disabled=!item.previousElementSibling;
      item.querySelector('button:last-of-type').disabled=!item.nextElementSibling;
    }
  }
  function move(item,target){
    if(!target||target===item)return;
    if(item.offsetTop<target.offsetTop)target.after(item);
    else target.before(item);
    refresh();
    item.scrollIntoView({block:'nearest'});
  }
  const rows=new Map();
  for(const [id,name] of algorithms){
    const item=document.createElement('li'),row=document.createElement('div');
    item.draggable=true;
    item.dataset.id=id;
    const label=document.createElement('span');
    label.textContent=name;
    row.append(label);
    for(const up of [true,false]){
      const button=document.createElement('button');
      button.type='button';
      button.textContent=up?'↑':'↓';
      button.setAttribute('aria-label','Move '+name+(up?' up':' down'));
      button.onclick=()=>{
        move(item,up?item.previousElementSibling:item.nextElementSibling);
        (button.disabled?item.querySelector('button:enabled'):button).focus();
      };
      row.append(button);
    }
    item.append(row);
    item.ondragstart=e=>{
      drag=item;
      e.dataTransfer.setData('text/plain',id);
      e.dataTransfer.effectAllowed='move';
    };
    item.ondragover=e=>{
      e.preventDefault();
      e.stopPropagation();
      if(drag)item.classList.add('over');
    };
    item.ondragleave=()=>item.classList.remove('over');
    item.ondrop=e=>{
      e.preventDefault();
      e.stopPropagation();
      item.classList.remove('over');
      if(drag)move(drag,item);
    };
    item.ondragend=()=>{drag=null;document.body.classList.remove('drag')};
    rows.set(id,item);
  }
  function reset(){
    list.replaceChildren(...rows.values());
    list.scrollTop=0;
    refresh();
  }
  reset();
  try{
    const ids=JSON.parse(localStorage.getItem(key));
    if(Array.isArray(ids)&&ids.length===rows.size&&algorithms.every(([id])=>ids.includes(id))){
      list.replaceChildren(...ids.map(id=>rows.get(id)));
      refresh();
    }
  }catch{}
  const ids=()=>Array.from(list.children,item=>item.dataset.id);
  document.getElementById('reset-order').onclick=reset;
  document.getElementById('video-order').onclose=()=>{
    try{localStorage.setItem(key,JSON.stringify(ids()))}catch{}
  };
  return ()=>ids().map(id=>algorithms.find(([value])=>value===id));
}
