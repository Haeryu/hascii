const $ = id => document.getElementById(id);

const groups = {
  image: {image:'Image'},
  text: {color:'Color', ascii:'ASCII', braille:'Braille'},
  svg: {svg:'Color', lines:'Line art'},
  mosaic: {pixel:'Pixel Art', poly:'Low Poly'},
  sort: {sort:'Sorting'},
  oil: {oil:'Oil Painting'},
  decay: {decay:'Digital Decay'},
  lens: {lens:'Lens'},
  print: {pop:'Pop Art', paper:'Layered Paper', foil:'Metal Foil', sketch:'Sketch', stipple:'Stippling', engraving:'Engraving', halftone:'Halftone'},
  fourier: {fourier:'Desmos'},
  minecraft: {minecraft:'Minecraft'},
};

export const generatesAnimation=name=>['sort','oil','decay','lens'].includes(name);

const modeOptions = {
  sketch: {tool:['Tool','Pencil','Ballpoint','Charcoal'],density:['Density',1,200,100],pressure:['Pressure',0,200,100],original:['Original colors',false]},
  foil: {metal:['Metal','Gold','Silver','Rose gold','Iridescent','Original'],bands:['Levels',2,16,7],depth:['Relief',0,20,6]},
  pop: {palette:['Inks','Candy','Retro','Neon','Four prints','Original'],colors:['Colors',2,16,9],pitch:['Pitch',1,1440,7],offset:['Offset',0,100,4]},
  poly: {palette:['Palette','Original','Vivid','Marine'],points:['Points',4,null,1800],stroke:['Edges',0,200,0]},
  paper: {layers:['Layers',2,16,7],depth:['Depth',0,20,6],palette:['Paper','Sunset','Lagoon','Forest','Lilac','Graphite','Original']},
  stipple: {ink:['Ink','Original','Black'],dots:['Dots',1,200000,34000],radius:['Gain',1,200,100]},
  engraving: {ink:['Ink','Emerald','Navy','Sepia','Black','Original'],spacing:['Spacing',2,1440,4],density:['Density',1,200,108]},
  halftone: {screen:['Screen','CMYK','Black','Original'],pitch:['Pitch',4,1440,8],gain:['Ink',1,200,100]},
};
// Reserve three vertices for the enclosing triangle.
const maxSites=Math.floor(0xffffffff/16)-3;
const saved = new Map();
export function modes(request,change) {
  const group=$('ink'), style=$('style'), tools=$('effect-tools');
  const selection=new Map();
  function switchStyle() {
    const name=style.value;
    selection.set(group.value,name);
    tools.replaceChildren();
    if(modeOptions[name]){
      if(!saved.has(name))saved.set(name,makeFields(name));
      tools.append(...saved.get(name));
    }
    $('fourier-controls').hidden=group.value!=='fourier';
    $('sort-controls').hidden=$('sort-sound').hidden=name!=='sort';
    $('decay-controls').hidden=name!=='decay';
    $('lens-controls').hidden=name!=='lens';
    $('oil-controls').hidden=name!=='oil';
    $('clip-loop-label').hidden=!generatesAnimation(name);
    $('tone-field').hidden=name!=='image';
    $('vector-width').hidden=group.value==='text'||name==='minecraft'||name==='pixel';
    $('width-label').textContent=name==='image'||!$('clip-loop-label').hidden?'Width':'Export width';
    if (name==='pop') showColors();
    $('svg-controls').hidden=!['svg','lines'].includes(name);
    change(name);
  }
  function showColors(){
    $('pop-colors').parentElement.hidden=$('pop-palette').value!=='4';
  }
  function makeFields(name) {
    return Object.entries(modeOptions[name]).map(([key,[title,min,max,value,step]])=>{
      const label=document.createElement('label');
      label.textContent=title+' ';
      const input=document.createElement(typeof min==='string'?'select':'input');
      input.id=name+'-'+key;
      label.append(input);
      if(typeof min==='boolean'){
        input.type='checkbox';
        input.checked=min;
        label.prepend(input);
        input.onchange=request;
      }else if(input.tagName==='SELECT'){
        modeOptions[name][key].slice(1).forEach((s,i)=>input.add(new Option(s,i)));
        input.onchange=()=>{
          if(name==='pop')showColors();
          request();
        };
      }else if(['points','bands','layers','dots','colors','pitch','spacing'].includes(key)){
        Object.assign(input,{type:'number',min,value});
        if(max!=null)input.max=max;
        input.onchange=e=>{
          input.value=Math.max(min,Math.min(max??maxSites,input.value===''?value:Math.round(+input.value)));
          request(e);
        };
      }else{
        Object.assign(input,{type:'range',min,max,step:step||1,value});
        const output=document.createElement('output');
        output.htmlFor.add(input.id);
        const format=()=>key==='stroke'?(+input.value/10).toFixed(1):input.value;
        output.value=format();
        label.append(output);
        input.oninput=e=>{output.value=format();request(e)};
      }
      return label;
    });
  }
  function switchGroup(){
    const styles=Object.entries(groups[group.value]);
    style.replaceChildren(...styles.map(([v,s])=>new Option(s,v)));
    style.parentElement.hidden=styles.length===1;
    style.value=selection.get(group.value)||styles[0][0];
    switchStyle();
  }
  style.onchange=switchStyle;
  group.onchange=switchGroup;
  const query=new URLSearchParams(location.search);
  if([...$('tone').options].some(option=>option.value===query.get('tone')))$('tone').value=query.get('tone');
  const requested=query.get('mode')||(query.has('tone')?'image':'text');
  for(const [id,choices] of Object.entries(groups)){
    if(Object.hasOwn(choices,requested)) {group.value=id;selection.set(id,requested);break;}
    if(id===requested)group.value=id;
  }
  switchGroup();
  return ()=>Object.fromEntries([...tools.querySelectorAll('input,select')].map(el=>[el.id.slice(style.value.length+1),el.type==='checkbox'?el.checked:+el.value]));
}
