var G=globalThis,K=G.ShadowRoot&&(G.ShadyCSS===void 0||G.ShadyCSS.nativeShadow)&&"adoptedStyleSheets"in Document.prototype&&"replace"in CSSStyleSheet.prototype,Fe=Symbol(),Be=new WeakMap,J=class{constructor(e,t,i){if(this._$cssResult$=!0,i!==Fe)throw Error("CSSResult is not constructable. Use `unsafeCSS` or `css` instead.");this.cssText=e,this.t=t}get styleSheet(){let e=this.o,t=this.t;if(K&&e===void 0){let i=t!==void 0&&t.length===1;i&&(e=Be.get(t)),e===void 0&&((this.o=e=new CSSStyleSheet).replaceSync(this.cssText),i&&Be.set(t,e))}return e}toString(){return this.cssText}},ze=s=>new J(typeof s=="string"?s:s+"",void 0,Fe);var Ve=(s,e)=>{if(K)s.adoptedStyleSheets=e.map(t=>t instanceof CSSStyleSheet?t:t.styleSheet);else for(let t of e){let i=document.createElement("style"),n=G.litNonce;n!==void 0&&i.setAttribute("nonce",n),i.textContent=t.cssText,s.appendChild(i)}},fe=K?s=>s:s=>s instanceof CSSStyleSheet?(e=>{let t="";for(let i of e.cssRules)t+=i.cssText;return ze(t)})(s):s;var{is:Nt,defineProperty:Lt,getOwnPropertyDescriptor:It,getOwnPropertyNames:Ut,getOwnPropertySymbols:Dt,getPrototypeOf:Ht}=Object,Z=globalThis,We=Z.trustedTypes,jt=We?We.emptyScript:"",Bt=Z.reactiveElementPolyfillSupport,H=(s,e)=>s,ge={toAttribute(s,e){switch(e){case Boolean:s=s?jt:null;break;case Object:case Array:s=s==null?s:JSON.stringify(s)}return s},fromAttribute(s,e){let t=s;switch(e){case Boolean:t=s!==null;break;case Number:t=s===null?null:Number(s);break;case Object:case Array:try{t=JSON.parse(s)}catch{t=null}}return t}},Je=(s,e)=>!Nt(s,e),Ge={attribute:!0,type:String,converter:ge,reflect:!1,useDefault:!1,hasChanged:Je};Symbol.metadata??=Symbol("metadata"),Z.litPropertyMetadata??=new WeakMap;var A=class extends HTMLElement{static addInitializer(e){this._$Ei(),(this.l??=[]).push(e)}static get observedAttributes(){return this.finalize(),this._$Eh&&[...this._$Eh.keys()]}static createProperty(e,t=Ge){if(t.state&&(t.attribute=!1),this._$Ei(),this.prototype.hasOwnProperty(e)&&((t=Object.create(t)).wrapped=!0),this.elementProperties.set(e,t),!t.noAccessor){let i=Symbol(),n=this.getPropertyDescriptor(e,i,t);n!==void 0&&Lt(this.prototype,e,n)}}static getPropertyDescriptor(e,t,i){let{get:n,set:a}=It(this.prototype,e)??{get(){return this[t]},set(o){this[t]=o}};return{get:n,set(o){let l=n?.call(this);a?.call(this,o),this.requestUpdate(e,l,i)},configurable:!0,enumerable:!0}}static getPropertyOptions(e){return this.elementProperties.get(e)??Ge}static _$Ei(){if(this.hasOwnProperty(H("elementProperties")))return;let e=Ht(this);e.finalize(),e.l!==void 0&&(this.l=[...e.l]),this.elementProperties=new Map(e.elementProperties)}static finalize(){if(this.hasOwnProperty(H("finalized")))return;if(this.finalized=!0,this._$Ei(),this.hasOwnProperty(H("properties"))){let t=this.properties,i=[...Ut(t),...Dt(t)];for(let n of i)this.createProperty(n,t[n])}let e=this[Symbol.metadata];if(e!==null){let t=litPropertyMetadata.get(e);if(t!==void 0)for(let[i,n]of t)this.elementProperties.set(i,n)}this._$Eh=new Map;for(let[t,i]of this.elementProperties){let n=this._$Eu(t,i);n!==void 0&&this._$Eh.set(n,t)}this.elementStyles=this.finalizeStyles(this.styles)}static finalizeStyles(e){let t=[];if(Array.isArray(e)){let i=new Set(e.flat(1/0).reverse());for(let n of i)t.unshift(fe(n))}else e!==void 0&&t.push(fe(e));return t}static _$Eu(e,t){let i=t.attribute;return i===!1?void 0:typeof i=="string"?i:typeof e=="string"?e.toLowerCase():void 0}constructor(){super(),this._$Ep=void 0,this.isUpdatePending=!1,this.hasUpdated=!1,this._$Em=null,this._$Ev()}_$Ev(){this._$ES=new Promise(e=>this.enableUpdating=e),this._$AL=new Map,this._$E_(),this.requestUpdate(),this.constructor.l?.forEach(e=>e(this))}addController(e){(this._$EO??=new Set).add(e),this.renderRoot!==void 0&&this.isConnected&&e.hostConnected?.()}removeController(e){this._$EO?.delete(e)}_$E_(){let e=new Map,t=this.constructor.elementProperties;for(let i of t.keys())this.hasOwnProperty(i)&&(e.set(i,this[i]),delete this[i]);e.size>0&&(this._$Ep=e)}createRenderRoot(){let e=this.shadowRoot??this.attachShadow(this.constructor.shadowRootOptions);return Ve(e,this.constructor.elementStyles),e}connectedCallback(){this.renderRoot??=this.createRenderRoot(),this.enableUpdating(!0),this._$EO?.forEach(e=>e.hostConnected?.())}enableUpdating(e){}disconnectedCallback(){this._$EO?.forEach(e=>e.hostDisconnected?.())}attributeChangedCallback(e,t,i){this._$AK(e,i)}_$ET(e,t){let i=this.constructor.elementProperties.get(e),n=this.constructor._$Eu(e,i);if(n!==void 0&&i.reflect===!0){let a=(i.converter?.toAttribute!==void 0?i.converter:ge).toAttribute(t,i.type);this._$Em=e,a==null?this.removeAttribute(n):this.setAttribute(n,a),this._$Em=null}}_$AK(e,t){let i=this.constructor,n=i._$Eh.get(e);if(n!==void 0&&this._$Em!==n){let a=i.getPropertyOptions(n),o=typeof a.converter=="function"?{fromAttribute:a.converter}:a.converter?.fromAttribute!==void 0?a.converter:ge;this._$Em=n;let l=o.fromAttribute(t,a.type);this[n]=l??this._$Ej?.get(n)??l,this._$Em=null}}requestUpdate(e,t,i,n=!1,a){if(e!==void 0){let o=this.constructor;if(n===!1&&(a=this[e]),i??=o.getPropertyOptions(e),!((i.hasChanged??Je)(a,t)||i.useDefault&&i.reflect&&a===this._$Ej?.get(e)&&!this.hasAttribute(o._$Eu(e,i))))return;this.C(e,t,i)}this.isUpdatePending===!1&&(this._$ES=this._$EP())}C(e,t,{useDefault:i,reflect:n,wrapped:a},o){i&&!(this._$Ej??=new Map).has(e)&&(this._$Ej.set(e,o??t??this[e]),a!==!0||o!==void 0)||(this._$AL.has(e)||(this.hasUpdated||i||(t=void 0),this._$AL.set(e,t)),n===!0&&this._$Em!==e&&(this._$Eq??=new Set).add(e))}async _$EP(){this.isUpdatePending=!0;try{await this._$ES}catch(t){Promise.reject(t)}let e=this.scheduleUpdate();return e!=null&&await e,!this.isUpdatePending}scheduleUpdate(){return this.performUpdate()}performUpdate(){if(!this.isUpdatePending)return;if(!this.hasUpdated){if(this.renderRoot??=this.createRenderRoot(),this._$Ep){for(let[n,a]of this._$Ep)this[n]=a;this._$Ep=void 0}let i=this.constructor.elementProperties;if(i.size>0)for(let[n,a]of i){let{wrapped:o}=a,l=this[n];o!==!0||this._$AL.has(n)||l===void 0||this.C(n,void 0,a,l)}}let e=!1,t=this._$AL;try{e=this.shouldUpdate(t),e?(this.willUpdate(t),this._$EO?.forEach(i=>i.hostUpdate?.()),this.update(t)):this._$EM()}catch(i){throw e=!1,this._$EM(),i}e&&this._$AE(t)}willUpdate(e){}_$AE(e){this._$EO?.forEach(t=>t.hostUpdated?.()),this.hasUpdated||(this.hasUpdated=!0,this.firstUpdated(e)),this.updated(e)}_$EM(){this._$AL=new Map,this.isUpdatePending=!1}get updateComplete(){return this.getUpdateComplete()}getUpdateComplete(){return this._$ES}shouldUpdate(e){return!0}update(e){this._$Eq&&=this._$Eq.forEach(t=>this._$ET(t,this[t])),this._$EM()}updated(e){}firstUpdated(e){}};A.elementStyles=[],A.shadowRootOptions={mode:"open"},A[H("elementProperties")]=new Map,A[H("finalized")]=new Map,Bt?.({ReactiveElement:A}),(Z.reactiveElementVersions??=[]).push("2.1.2");var $e=globalThis,Ke=s=>s,X=$e.trustedTypes,Ze=X?X.createPolicy("lit-html",{createHTML:s=>s}):void 0,be="$lit$",E=`lit$${Math.random().toFixed(9).slice(2)}$`,ye="?"+E,Ft=`<${ye}>`,P=document,B=()=>P.createComment(""),F=s=>s===null||typeof s!="object"&&typeof s!="function",we=Array.isArray,st=s=>we(s)||typeof s?.[Symbol.iterator]=="function",ve=`[ \t\n\f\r]`,j=/<(?:(!--|\/[^a-zA-Z])|(\/?[a-zA-Z][^>\s]*)|(\/?$))/g,Xe=/-->/g,Ye=/>/g,R=RegExp(`>|${ve}(?:([^\\s"'>=/]+)(${ve}*=${ve}*(?:[^ \t\n\f\r"'\`<>=]|("|')|))|$)`,"g"),Qe=/'/g,et=/"/g,it=/^(?:script|style|textarea|title)$/i,_e=s=>(e,...t)=>({_$litType$:s,strings:e,values:t}),r=_e(1),Se=_e(2),ks=_e(3),_=Symbol.for("lit-noChange"),g=Symbol.for("lit-nothing"),tt=new WeakMap,O=P.createTreeWalker(P,129);function nt(s,e){if(!we(s)||!s.hasOwnProperty("raw"))throw Error("invalid template strings array");return Ze!==void 0?Ze.createHTML(e):e}var at=(s,e)=>{let t=s.length-1,i=[],n,a=e===2?"<svg>":e===3?"<math>":"",o=j;for(let l=0;l<t;l++){let c=s[l],d,p,h=-1,m=0;for(;m<c.length&&(o.lastIndex=m,p=o.exec(c),p!==null);)m=o.lastIndex,o===j?p[1]==="!--"?o=Xe:p[1]!==void 0?o=Ye:p[2]!==void 0?(it.test(p[2])&&(n=RegExp("</"+p[2],"g")),o=R):p[3]!==void 0&&(o=R):o===R?p[0]===">"?(o=n??j,h=-1):p[1]===void 0?h=-2:(h=o.lastIndex-p[2].length,d=p[1],o=p[3]===void 0?R:p[3]==='"'?et:Qe):o===et||o===Qe?o=R:o===Xe||o===Ye?o=j:(o=R,n=void 0);let u=o===R&&s[l+1].startsWith("/>")?" ":"";a+=o===j?c+Ft:h>=0?(i.push(d),c.slice(0,h)+be+c.slice(h)+E+u):c+E+(h===-2?l:u)}return[nt(s,a+(s[t]||"<?>")+(e===2?"</svg>":e===3?"</math>":"")),i]},z=class s{constructor({strings:e,_$litType$:t},i){let n;this.parts=[];let a=0,o=0,l=e.length-1,c=this.parts,[d,p]=at(e,t);if(this.el=s.createElement(d,i),O.currentNode=this.el.content,t===2||t===3){let h=this.el.content.firstChild;h.replaceWith(...h.childNodes)}for(;(n=O.nextNode())!==null&&c.length<l;){if(n.nodeType===1){if(n.hasAttributes())for(let h of n.getAttributeNames())if(h.endsWith(be)){let m=p[o++],u=n.getAttribute(h).split(E),f=/([.?@])?(.*)/.exec(m);c.push({type:1,index:a,name:f[2],strings:u,ctor:f[1]==="."?Q:f[1]==="?"?ee:f[1]==="@"?te:L}),n.removeAttribute(h)}else h.startsWith(E)&&(c.push({type:6,index:a}),n.removeAttribute(h));if(it.test(n.tagName)){let h=n.textContent.split(E),m=h.length-1;if(m>0){n.textContent=X?X.emptyScript:"";for(let u=0;u<m;u++)n.append(h[u],B()),O.nextNode(),c.push({type:2,index:++a});n.append(h[m],B())}}}else if(n.nodeType===8)if(n.data===ye)c.push({type:2,index:a});else{let h=-1;for(;(h=n.data.indexOf(E,h+1))!==-1;)c.push({type:7,index:a}),h+=E.length-1}a++}}static createElement(e,t){let i=P.createElement("template");return i.innerHTML=e,i}};function N(s,e,t=s,i){if(e===_)return e;let n=i!==void 0?t._$Co?.[i]:t._$Cl,a=F(e)?void 0:e._$litDirective$;return n?.constructor!==a&&(n?._$AO?.(!1),a===void 0?n=void 0:(n=new a(s),n._$AT(s,t,i)),i!==void 0?(t._$Co??=[])[i]=n:t._$Cl=n),n!==void 0&&(e=N(s,n._$AS(s,e.values),n,i)),e}var Y=class{constructor(e,t){this._$AV=[],this._$AN=void 0,this._$AD=e,this._$AM=t}get parentNode(){return this._$AM.parentNode}get _$AU(){return this._$AM._$AU}u(e){let{el:{content:t},parts:i}=this._$AD,n=(e?.creationScope??P).importNode(t,!0);O.currentNode=n;let a=O.nextNode(),o=0,l=0,c=i[0];for(;c!==void 0;){if(o===c.index){let d;c.type===2?d=new U(a,a.nextSibling,this,e):c.type===1?d=new c.ctor(a,c.name,c.strings,this,e):c.type===6&&(d=new se(a,this,e)),this._$AV.push(d),c=i[++l]}o!==c?.index&&(a=O.nextNode(),o++)}return O.currentNode=P,n}p(e){let t=0;for(let i of this._$AV)i!==void 0&&(i.strings!==void 0?(i._$AI(e,i,t),t+=i.strings.length-2):i._$AI(e[t])),t++}},U=class s{get _$AU(){return this._$AM?._$AU??this._$Cv}constructor(e,t,i,n){this.type=2,this._$AH=g,this._$AN=void 0,this._$AA=e,this._$AB=t,this._$AM=i,this.options=n,this._$Cv=n?.isConnected??!0}get parentNode(){let e=this._$AA.parentNode,t=this._$AM;return t!==void 0&&e?.nodeType===11&&(e=t.parentNode),e}get startNode(){return this._$AA}get endNode(){return this._$AB}_$AI(e,t=this){e=N(this,e,t),F(e)?e===g||e==null||e===""?(this._$AH!==g&&this._$AR(),this._$AH=g):e!==this._$AH&&e!==_&&this._(e):e._$litType$!==void 0?this.$(e):e.nodeType!==void 0?this.T(e):st(e)?this.k(e):this._(e)}O(e){return this._$AA.parentNode.insertBefore(e,this._$AB)}T(e){this._$AH!==e&&(this._$AR(),this._$AH=this.O(e))}_(e){this._$AH!==g&&F(this._$AH)?this._$AA.nextSibling.data=e:this.T(P.createTextNode(e)),this._$AH=e}$(e){let{values:t,_$litType$:i}=e,n=typeof i=="number"?this._$AC(e):(i.el===void 0&&(i.el=z.createElement(nt(i.h,i.h[0]),this.options)),i);if(this._$AH?._$AD===n)this._$AH.p(t);else{let a=new Y(n,this),o=a.u(this.options);a.p(t),this.T(o),this._$AH=a}}_$AC(e){let t=tt.get(e.strings);return t===void 0&&tt.set(e.strings,t=new z(e)),t}k(e){we(this._$AH)||(this._$AH=[],this._$AR());let t=this._$AH,i,n=0;for(let a of e)n===t.length?t.push(i=new s(this.O(B()),this.O(B()),this,this.options)):i=t[n],i._$AI(a),n++;n<t.length&&(this._$AR(i&&i._$AB.nextSibling,n),t.length=n)}_$AR(e=this._$AA.nextSibling,t){for(this._$AP?.(!1,!0,t);e!==this._$AB;){let i=Ke(e).nextSibling;Ke(e).remove(),e=i}}setConnected(e){this._$AM===void 0&&(this._$Cv=e,this._$AP?.(e))}},L=class{get tagName(){return this.element.tagName}get _$AU(){return this._$AM._$AU}constructor(e,t,i,n,a){this.type=1,this._$AH=g,this._$AN=void 0,this.element=e,this.name=t,this._$AM=n,this.options=a,i.length>2||i[0]!==""||i[1]!==""?(this._$AH=Array(i.length-1).fill(new String),this.strings=i):this._$AH=g}_$AI(e,t=this,i,n){let a=this.strings,o=!1;if(a===void 0)e=N(this,e,t,0),o=!F(e)||e!==this._$AH&&e!==_,o&&(this._$AH=e);else{let l=e,c,d;for(e=a[0],c=0;c<a.length-1;c++)d=N(this,l[i+c],t,c),d===_&&(d=this._$AH[c]),o||=!F(d)||d!==this._$AH[c],d===g?e=g:e!==g&&(e+=(d??"")+a[c+1]),this._$AH[c]=d}o&&!n&&this.j(e)}j(e){e===g?this.element.removeAttribute(this.name):this.element.setAttribute(this.name,e??"")}},Q=class extends L{constructor(){super(...arguments),this.type=3}j(e){this.element[this.name]=e===g?void 0:e}},ee=class extends L{constructor(){super(...arguments),this.type=4}j(e){this.element.toggleAttribute(this.name,!!e&&e!==g)}},te=class extends L{constructor(e,t,i,n,a){super(e,t,i,n,a),this.type=5}_$AI(e,t=this){if((e=N(this,e,t,0)??g)===_)return;let i=this._$AH,n=e===g&&i!==g||e.capture!==i.capture||e.once!==i.once||e.passive!==i.passive,a=e!==g&&(i===g||n);n&&this.element.removeEventListener(this.name,this,i),a&&this.element.addEventListener(this.name,this,e),this._$AH=e}handleEvent(e){typeof this._$AH=="function"?this._$AH.call(this.options?.host??this.element,e):this._$AH.handleEvent(e)}},se=class{constructor(e,t,i){this.element=e,this.type=6,this._$AN=void 0,this._$AM=t,this.options=i}get _$AU(){return this._$AM._$AU}_$AI(e){N(this,e)}},rt={M:be,P:E,A:ye,C:1,L:at,R:Y,D:st,V:N,I:U,H:L,N:ee,U:te,B:Q,F:se},zt=$e.litHtmlPolyfillSupport;zt?.(z,U),($e.litHtmlVersions??=[]).push("3.3.2");var ot=(s,e,t)=>{let i=t?.renderBefore??e,n=i._$litPart$;if(n===void 0){let a=t?.renderBefore??null;i._$litPart$=n=new U(e.insertBefore(B(),a),a,void 0,t??{})}return n._$AI(s),n};var ke=globalThis,y=class extends A{constructor(){super(...arguments),this.renderOptions={host:this},this._$Do=void 0}createRenderRoot(){let e=super.createRenderRoot();return this.renderOptions.renderBefore??=e.firstChild,e}update(e){let t=this.render();this.hasUpdated||(this.renderOptions.isConnected=this.isConnected),super.update(e),this._$Do=ot(t,this.renderRoot,this.renderOptions)}connectedCallback(){super.connectedCallback(),this._$Do?.setConnected(!0)}disconnectedCallback(){super.disconnectedCallback(),this._$Do?.setConnected(!1)}render(){return _}};y._$litElement$=!0,y.finalized=!0,ke.litElementHydrateSupport?.({LitElement:y});var Vt=ke.litElementPolyfillSupport;Vt?.({LitElement:y});(ke.litElementVersions??=[]).push("4.2.2");var S={ATTRIBUTE:1,CHILD:2,PROPERTY:3,BOOLEAN_ATTRIBUTE:4,EVENT:5,ELEMENT:6},I=s=>(...e)=>({_$litDirective$:s,values:e}),C=class{constructor(e){}get _$AU(){return this._$AM._$AU}_$AT(e,t,i){this._$Ct=e,this._$AM=t,this._$Ci=i}_$AS(e,t){return this.update(e,t)}update(e,t){return this.render(...t)}};var{I:Wt}=rt,lt=s=>s;var ie=s=>s.strings===void 0,ct=()=>document.createComment(""),D=(s,e,t)=>{let i=s._$AA.parentNode,n=e===void 0?s._$AB:e._$AA;if(t===void 0){let a=i.insertBefore(ct(),n),o=i.insertBefore(ct(),n);t=new Wt(a,o,s,s.options)}else{let a=t._$AB.nextSibling,o=t._$AM,l=o!==s;if(l){let c;t._$AQ?.(s),t._$AM=s,t._$AP!==void 0&&(c=s._$AU)!==o._$AU&&t._$AP(c)}if(a!==n||l){let c=t._$AA;for(;c!==a;){let d=lt(c).nextSibling;lt(i).insertBefore(c,n),c=d}}}return t},M=(s,e,t=s)=>(s._$AI(e,t),s),Gt={},ne=(s,e=Gt)=>s._$AH=e,dt=s=>s._$AH,ae=s=>{s._$AR(),s._$AA.remove()};var ht=(s,e,t)=>{let i=new Map;for(let n=e;n<=t;n++)i.set(s[n],n);return i},re=I(class extends C{constructor(s){if(super(s),s.type!==S.CHILD)throw Error("repeat() can only be used in text expressions")}dt(s,e,t){let i;t===void 0?t=e:e!==void 0&&(i=e);let n=[],a=[],o=0;for(let l of s)n[o]=i?i(l,o):o,a[o]=t(l,o),o++;return{values:a,keys:n}}render(s,e,t){return this.dt(s,e,t).values}update(s,[e,t,i]){let n=dt(s),{values:a,keys:o}=this.dt(e,t,i);if(!Array.isArray(n))return this.ut=o,a;let l=this.ut??=[],c=[],d,p,h=0,m=n.length-1,u=0,f=a.length-1;for(;h<=m&&u<=f;)if(n[h]===null)h++;else if(n[m]===null)m--;else if(l[h]===o[u])c[u]=M(n[h],a[u]),h++,u++;else if(l[m]===o[f])c[f]=M(n[m],a[f]),m--,f--;else if(l[h]===o[f])c[f]=M(n[h],a[f]),D(s,c[f+1],n[h]),h++,f--;else if(l[m]===o[u])c[u]=M(n[m],a[u]),D(s,n[h],n[m]),m--,u++;else if(d===void 0&&(d=ht(o,u,f),p=ht(l,h,m)),d.has(l[h]))if(d.has(l[m])){let b=p.get(o[u]),q=b!==void 0?n[b]:null;if(q===null){let w=D(s,n[h]);M(w,a[u]),c[u]=w}else c[u]=M(q,a[u]),D(s,n[h],q),n[b]=null;u++}else ae(n[m]),m--;else ae(n[h]),h++;for(;u<=f;){let b=D(s,c[f+1]);M(b,a[u]),c[u++]=b}for(;h<=m;){let b=n[h++];b!==null&&ae(b)}return this.ut=o,ne(s,c),_}});var Jt={overview:"M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",nodes:"M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm0 11h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM7 6.5h.2M7 17.5h.2",models:"m12 2 9.5 5-9.5 5L2.5 7 12 2Zm-9.5 10 9.5 5 9.5-5m-19 5 9.5 5 9.5-5",activity:"M2 12h5l3-9 4 18 3-9h5",latency:"M21 13a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 13V9m0 4 3 2M10 1h4",speed:"M3.3 19a10 10 0 1 1 17.4 0H3.3ZM12 14l5-6M6 13h1m11 0h1M9 8l-.5-1",rescan:"M20 10a8.3 8.3 0 0 0-14-4L3 9m0-5v5h5m-4 5a8.3 8.3 0 0 0 14 4l3-3m0 5v-5h-5",clock:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2",history:"M3 11a9 9 0 1 1 2.4 7.3M3 5v6h6m3-4v5l3 2",cloud:"M6 19a5 5 0 0 1-.7-9.95 7 7 0 0 1 13.5 2A4 4 0 0 1 18 19Z",down:"m6 9 6 6 6-6",right:"m9 6 6 6-6 6",left:"m15 6-6 6 6 6",arrow:"M4 12h16m-6-6 6 6-6 6",close:"M6 6l12 12M6 18 18 6",search:"M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",chat:"M21 11a8 8 0 0 1-8 8H8l-5 3v-10a9 9 0 0 1 18-1ZM8 12h.1m3.9 0h.1m3.9 0h.1",audio:"M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4",text:"M4 5h16M4 10h11M4 15h16M4 20h8"};function v(s,e=18){return r`<svg width=${e} height=${e} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d=${Jt[s]} />
  </svg>`}var le=5,$={bytes:s=>s>0?`${(s/1e9).toFixed(1)} GB`:"\u2014",ctx:s=>s?s>=1e3?`${(s/1e3).toFixed(0)}k`:String(s):"\u2014",duration:s=>s==null||s<0?"\u2014":s<1e3?`${s.toFixed(0)}ms`:s<1e4?`${(s/1e3).toFixed(1)}s`:s<6e4?`${Math.floor(s/1e3)}s`:`${Math.floor(s/6e4)}m ${(s%6e4/1e3).toFixed(0)}s`,countdown:s=>{if(!s||s<=0)return"\u2014";let e=s-Date.now();if(e<=0)return"now";let t=Math.ceil(e/6e4),i=Math.floor(t/60),n=Math.floor(i/24),a=i%24,o=t%60;return n>0?a>0?`${n}d ${a}h`:`${n}d`:i>0?o>0?`${i}h ${o}m`:`${i}h`:t<1?"< 1m":`${t}m`},tps:s=>s>0?s.toFixed(1):"\u2014",params:s=>s>0?`${s.toFixed(1)}B`:"\u2014",ago:s=>{if(!s)return"\u2014";let e=Date.now()-s;return e<5e3?"just now":e<6e4?`${Math.floor(e/1e3)}s ago`:e<36e5?`${Math.floor(e/6e4)}m ago`:`${Math.floor(e/36e5)}h ago`},status:s=>s==="success"?"Success":s==="waiting"?"Waiting":s==="running"?"Running":s==="aborted"?"Aborted":s==="capacity"?"Capacity":s==="rejected"?"Rejected":"Failed"};function ft(s){return s==="client_disconnect"?"Client disconnected":s==="upstream_abort"?"Upstream aborted":s||"Unknown"}function gt(s){return s==="capacity"?"Capacity":s==="network"?"Network":s==="timeout"?"Timeout":s==="upstream_error"?"Upstream error":s==="client_abort"?"Client abort":s||"Unknown"}function vt(s){return s==="retry_now"?"Retry now":s==="retry_later"?"Retry in a few seconds":s==="switch_model"?"Try another model":s==="no_retry"?"No retry needed":s||"No hint"}function ce(s){return!s||s<=0?"muted":s<500?"good":s<2e3?"warn":"bad"}function Ae(s){return s==="embeddings"?"Embeddings":s==="completions"?"Completions":s==="systemone"?"SystemOne":s==="audio"?"Audio":"Chat"}function $t(s){if(s.selectedNode&&s.selectedNode.includes("ollama.com")||s.selectedModel&&s.selectedModel.includes("ollama.com")||s.selectedModel&&s.selectedModel.includes("(cloud)"))return!0;let e=s.attempts?.find(t=>t.status==="success"||t.status==="running"||t.status==="waiting");return e?e.nodeHost?.includes("ollama.com")??!1:!1}function bt(s){return s.selectedModel||s.candidates?.[0]?.modelName||"\u2014"}function yt(s){return s.status!=="failed"&&s.status!=="rejected"?null:s.error?s.error:s.attempts?.[s.attempts.length-1]?.error||null}function Ee(s){return s.promptChars>0?`[redacted] \xB7 ${s.promptChars} chars`:"No preview"}function wt(s){let e=[];return s.inputSummary&&e.push(s.inputSummary),s.candidateCount>0&&e.push(`${s.candidateCount} candidate${s.candidateCount===1?"":"s"}`),s.attemptCount>1?e.push(`${s.attemptCount} attempts`):s.attemptCount===1&&s.status!=="running"&&s.status!=="waiting"&&e.push("1 attempt"),s.stream&&e.push("stream"),e}function _t(s={}){let e=[];return s.supportsVision&&e.push(r`<span class="cap vision">Vision</span>`),s.supportsTools&&e.push(r`<span class="cap tools">Tools</span>`),s.supportsThinking&&e.push(r`<span class="cap thinking">Thinking</span>`),s.supportsAudio&&e.push(r`<span class="cap audio">Audio</span>`),s.supportsDecision&&e.push(r`<span class="cap decision" title="SystemOne decision model">Decision</span>`),s.isEmbedding&&e.push(r`<span class="cap embedding">Embed</span>`),e.length?r`<div class="caps">${e}</div>`:r`<span class="muted cap-fallback">text</span>`}function St(s=[]){let e=s.flatMap(c=>Object.values(c.models||{})),t=s.filter(c=>c.reachable).length,i=s.reduce((c,d)=>c+(d.activeRequests||0),0),n=e.map(c=>c.recentTtft).filter(c=>c>0),a=e.map(c=>c.recentTps).filter(c=>c>0),o=n.length?n.reduce((c,d)=>c+d,0)/n.length:0,l=a.length?a.reduce((c,d)=>c+d,0)/a.length:0;return{online:t,totalNodes:s.length,totalModels:e.length,totalReqs:i,avgLat:o,avgTps:l}}function kt(s={}){let e=[];return s.preferReasoning&&e.push(r`<span class="badge b-yellow">reasoning</span>`),s.preferFast&&e.push(r`<span class="badge b-blue">fast</span>`),s.hasCodeSignals&&e.push(r`<span class="badge">code</span>`),s.needsTools&&e.push(r`<span class="badge b-blue">tools</span>`),s.needsVision&&e.push(r`<span class="badge">vision</span>`),s.needsAudio&&e.push(r`<span class="badge">audio</span>`),s.needsEmbeddings&&e.push(r`<span class="badge b-green">embedding</span>`),e.length?e:r`<span class="muted">—</span>`}var x=s=>s>0?`+${s.toFixed(1)}`:s<0?`\u2212${Math.abs(s).toFixed(1)}`:"0.0",oe=s=>s>.05?"rd-pos":s<-.05?"rd-neg":"rd-zero",Kt={measured:"measured",blended:"measured + estimate",estimated:"estimate",live:"live",static:"model info"};function de(s){return Array.isArray(s?.rationale?.factors)}var Zt=new Set(["quality","latency","throughput","context","warm"]);function At(s,e){return s.id==="thinking"&&s.source==="live"?!0:Zt.has(s.id)?s.weight>0:e.some(t=>t!==0)}function he(s,e){return s?.rationale?.factors?.find(t=>t.id===e)}function Xt(s){let e=s.find(de);return e?e.rationale.factors.filter(t=>At(t,s.map(i=>he(i,t.id)?.points??0))):[]}function Yt(s){return s.length>18?`${s.slice(0,17)}\u2026`:s}function Qt(s){return String(s||"").replace(/^https?:\/\//,"").replace(/:11434$/,"")}function es(s){let e=s[0],t=e?.rationale;if(!t?.ranking)return"";let{ranking:i}=t;if(!i.against)return r`<span class="rd-verdict-main">Only one eligible candidate.</span>`;let n=he(e,i.decisive);return r`
    <span class="rd-verdict-main">
      <strong>${e.modelName}</strong> leads
      <span class="rd-pos">${x(i.gap)}</span> over ${i.against}
    </span>
    ${n?r`<span class="rd-verdict-why">
          mainly <strong>${n.label}</strong>
          <span class="${oe(i.decisiveDelta)}">${x(i.decisiveDelta)}</span>
          — ${n.detail}
        </span>`:""}
  `}function ts(s,e){let t=e.filter(n=>n.weight>0&&["quality","latency","throughput","context","warm","thinking"].includes(n.id)),i=t.reduce((n,a)=>n+a.weight,0)||1;return r`
    <div class="rd-weights" title="How much each factor can contribute under this profile">
      ${t.map(n=>r`
        <span class="rd-weight-seg rd-f-${n.id}" style="flex:${n.weight/i}"></span>`)}
    </div>
    <div class="rd-weight-legend">
      ${t.map(n=>r`
        <span class="rd-legend-item"><i class="rd-dot rd-f-${n.id}"></i>${n.label} ${n.weight}</span>`)}
    </div>
  `}function Et(s,e){let t=(s||[]).filter(de);if(!t.length)return"";let{profile:i,factors:n}=t[0].rationale;return r`
    <div class="rd-summary">
      <div class="rd-profile">
        <span class="badge b-blue">${i.kind}</span>
        <span class="rd-profile-reason">${e?r`
          ${e.model} · ${e.effort??e.fallback}
          · ${e.cached?"cached":$.duration(e.elapsedMs)}
          ${e.fallback?` \xB7 ${i.reason}`:""}
        `:i.reason}</span>
        ${i.tags.map(a=>r`<span class="badge">${a}</span>`)}
      </div>
      <div class="rd-verdict">${es(t)}</div>
      ${ts(i,n)}
    </div>
  `}function Ct(s,e){let t=(s||[]).filter(de);if(t.length<2)return"";let i=Xt(t),n=a=>`${a.modelName}@${a.nodeHost}`;return r`
    <div class="rd-matrix-wrap" role="region" aria-label="Candidate scores" tabindex="0">
      <table class="rd-matrix">
        <thead>
          <tr>
            <th></th>
            ${t.map(a=>r`
              <th class="${n(a)===e?"rd-col-winner":""}" title="${a.modelName} @ ${a.nodeHost}">
                <div class="rd-col-model">${Yt(a.modelName)}</div>
                <div class="rd-col-host">${Qt(a.nodeHost)}</div>
              </th>`)}
          </tr>
        </thead>
        <tbody>
          ${i.map(a=>r`
            <tr>
              <th class="rd-row-label" title="${a.detail}">${a.label}</th>
              ${t.map(o=>{let l=he(o,a.id);return r`<td class="${oe(l?.points??0)} ${n(o)===e?"rd-col-winner":""}"
                  title="${l?.detail??""}">${l?x(l.points):"\u2014"}</td>`})}
            </tr>`)}
          <tr class="rd-total-row">
            <th class="rd-row-label">Total</th>
            ${t.map(a=>r`
              <td class="${n(a)===e?"rd-col-winner":""}">${a.rationale.total.toFixed(1)}</td>`)}
          </tr>
        </tbody>
      </table>
    </div>
  `}function Mt(s,e,t){if(!de(s))return"";let i=s.rationale,n=e&&e.modelName===s.modelName&&e.nodeHost===s.nodeHost,a=i.factors.filter(l=>At(l,[l.points])),o=i.ranking;return r`
    <div class="rd-detail">
      ${i.predictedMs?r`<div class="rd-rank">
        Estimated ${$.duration(i.predictedMs)}
        ${t?.status==="success"&&t.latency>0?` \xB7 ${Math.round(Math.abs(i.predictedMs-t.latency)*100/t.latency)}% error`:""}
      </div>`:""}
      ${o&&o.against?r`<div class="rd-rank">
            ${n?r`Rank 1 of ${o.of} · <span class="rd-pos">${x(o.gap)}</span> vs ${o.against}`:r`Rank ${o.rank} of ${o.of} · <span class="rd-neg">${x(o.gap)}</span> vs ${o.against}${o.decisive?r`, mostly ${i.factors.find(l=>l.id===o.decisive)?.label??o.decisive} <span class="rd-neg">${x(o.decisiveDelta)}</span>`:""}`}
          </div>`:""}
      ${a.map(l=>{let c=he(e,l.id),d=!n&&c?l.points-c.points:null,p=Math.min(100,Math.abs(l.value)*100);return r`
          <div class="rd-factor">
            <div class="rd-factor-head">
              <span class="rd-factor-label">${l.label}</span>
              <span class="rd-meter ${l.value<0?"rd-meter-neg":""}">
                <span class="rd-meter-fill rd-f-${l.id}" style="width:${p}%"></span>
              </span>
              <span class="rd-factor-pts ${oe(l.points)}">${x(l.points)}</span>
              <span class="rd-factor-delta ${d===null?"":oe(d)}"
                title="Difference to the winner's contribution">${d===null||Math.abs(d)<.05?"":x(d)}</span>
            </div>
            <div class="rd-factor-detail">
              <span class="rd-src rd-src-${l.source}">${Kt[l.source]??l.source}</span>
              ${l.detail}
              <span class="rd-factor-calc">· ${(l.value*100).toFixed(0)}% × ${l.weight}</span>
            </div>
          </div>`})}
      <div class="rd-factor rd-factor-total">
        <div class="rd-factor-head">
          <span class="rd-factor-label">Total</span>
          <span class="rd-meter"></span>
          <span class="rd-factor-pts">${i.total.toFixed(1)}</span>
          <span class="rd-factor-delta"></span>
        </div>
      </div>
    </div>
  `}function xt(s="Typing"){return r`
    <span class="typing-indicator" aria-label="${s}">
      <span class="typing-dot"></span>
      <span class="typing-dot"></span>
      <span class="typing-dot"></span>
    </span>
  `}function ss(s,e={}){if(!s)return e.showTyping?xt(e.typingLabel||"Typing"):r`<span class="muted">(empty)</span>`;let t=[],i=/```(\w*)\n?([\s\S]*?)```/g,n=0,a;for(;(a=i.exec(s))!==null;){let l=s.slice(n,a.index);l&&t.push(ut(l));let c=a[1]||"",d=a[2];if((c==="json"||c==="")&&d.trim().startsWith("{"))try{d=JSON.stringify(JSON.parse(d),null,2),c="json"}catch{}t.push(r`<pre class="msg-code-block"><code class="msg-code-lang">${c?r`<span class="msg-code-label">${c}</span>`:""}</code><code class=${c?`language-${c}`:""}>${d}</code></pre>`),n=a.index+a[0].length}let o=s.slice(n);return o&&t.push(ut(o)),t}function ut(s){let e=[],t=/`([^`]+)`/g,i=0,n;for(;(n=t.exec(s))!==null;){let o=s.slice(i,n.index);o&&e.push(r`<span class="msg-text">${o}</span>`),e.push(r`<code class="msg-code-inline">${n[1]}</code>`),i=n.index+n[0].length}let a=s.slice(i);return a&&e.push(r`<span class="msg-text">${a}</span>`),e}function is(s,e=!1){return!s&&!e?"":r`
    <details class="msg-thinking ${e?"is-live":""}" ?open=${e}>
      <summary class="msg-thinking-summary">
        <span class="msg-thinking-icon">◆</span>
        Thinking
      </summary>
      <div class="msg-thinking-content">
        ${s||xt("Thinking in progress")}
      </div>
    </details>
  `}function ns(s){return!s||!s.length?"":r`
    <div class="msg-images">
      ${s.map(e=>r`
          <a
            class="msg-image-link"
            href="${e.url}"
            target="_blank"
            rel="noopener noreferrer"
            title="Open image"
          >
            <img
              class="msg-image-thumb"
              src="${e.url}"
              alt="Attached image"
              loading="lazy"
              decoding="async"
            />
          </a>
        `)}
    </div>
  `}function as(s){return s?.length?s.map(e=>{let t=e.function.arguments;try{t=JSON.stringify(JSON.parse(e.function.arguments),null,2)}catch{}return r`
      <div class="msg-tool-call">
        <div class="msg-tool-call-header">
          <span class="msg-tool-call-icon">ƒ</span>
          <span class="msg-tool-call-name">${e.function.name}</span>
          ${e.id?r`<span class="msg-tool-call-id">${e.id}</span>`:""}
        </div>
        <pre class="msg-tool-call-args">${t}</pre>
      </div>
    `}):""}function rs(s,e){let t=s.name||"";if(!t&&s.toolCallId&&e){for(let i of e)if(i.toolCalls){let n=i.toolCalls.find(a=>a.id===s.toolCallId);if(n){t=n.function.name;break}}}return r`
    <div class="msg-tool-result">
      <div class="msg-tool-result-header">
        <span class="msg-tool-result-icon">↩</span>
        ${t?r`<span class="msg-tool-result-name">${t}</span>`:r`<span class="msg-tool-result-name muted">tool result</span>`}
        ${s.toolCallId?r`<span class="msg-tool-call-id">${s.toolCallId}</span>`:""}
      </div>
      <pre class="msg-tool-result-content">${s.content||r`<span class="muted">(empty)</span>`}</pre>
    </div>
  `}function pt(s,e,t=!1){if(s.role==="tool")return rs(s,e);let i=is(s.thinking,t),n=as(s.toolCalls),a=ns(s.images),o=ss(s.content,{showTyping:t,typingLabel:"Assistant is typing"});return s.role==="system"&&s.content?.length>200?r`
      ${i}
      ${n}
      ${a}
      <details class="msg-system-details">
        <summary class="msg-system-summary">
          ${s.content.slice(0,120).trim()}…
        </summary>
        <div class="msg-body-inner">${o}</div>
      </details>
    `:r`${i}${n}${a}<div class="msg-body-inner">${o}</div>`}var mt={system:"System",user:"User",assistant:"Assistant",tool:"Tool",state:"State",question:"Question"};function k(s){return`${Math.round(s*100)}%`}function os(s,e){let t=Math.min(1,Math.max(0,Number(e.noul)||0));return r`
    <div class="so-answer">
      <div class="so-answer-title">${s}</div>
      <div class="so-noul">
        <span class="so-noul-label so-noul-label--false">false ${k(1-t)}</span>
        <div class="so-noul-bar" title="${k(t)} true">
          <div class="so-noul-fill so-noul-fill--false" style="width: ${k(1-t)}"></div>
          <div class="so-noul-fill so-noul-fill--true" style="width: ${k(t)}"></div>
        </div>
        <span class="so-noul-label so-noul-label--true">${k(t)} true</span>
      </div>
    </div>
  `}function ls(s,e){let t=e.probabilities||{},i=e.choice,n=Object.entries(t).sort((a,o)=>o[1]-a[1]);return r`
    <div class="so-answer">
      <div class="so-answer-title">${s} → <strong>${i}</strong>
        <span class="so-confidence" title="Distribution concentration (1 − H(p)/ln(N)); not calibrated correctness">conf ${k(Number(e.confidence)||0)}</span>
      </div>
      <div class="so-choice">
        ${n.map(([a,o])=>r`
            <div class="so-choice-row${a===i?" so-choice-row--winner":""}">
              <span class="so-choice-opt">${a}</span>
              <div class="so-choice-track">
                <div class="so-choice-fill" style="width: ${k(Number(o)||0)}"></div>
              </div>
              <span class="so-choice-pct">${k(Number(o)||0)}</span>
            </div>
          `)}
      </div>
    </div>
  `}function cs(s,e){let t=e.legend||{},i=e.probabilities||{},n=Object.keys(t),a=n.length,o=Number(e.score)||0,l=a>1?Math.min(1,Math.max(0,o/(a-1))):0;return r`
    <div class="so-answer">
      <div class="so-answer-title">${s} → <strong>score ${o.toFixed(2)}</strong>
        <span class="so-confidence" title="Distribution concentration (1 − H(p)/ln(N)); not calibrated correctness">conf ${k(Number(e.confidence)||0)}</span>
      </div>
      <div class="so-score">
        <div class="so-score-track">
          <div class="so-score-marker" style="left: ${k(l)}"></div>
        </div>
        <div class="so-score-legend">
          ${n.map(c=>r`
              <span class="so-score-criterion">
                <span class="so-score-idx">${c}</span> ${t[c]}
                <span class="so-choice-pct">${k(Number(i[c])||0)}</span>
              </span>
            `)}
        </div>
      </div>
    </div>
  `}function ds(s){let e=Object.entries(s||{});return e.length?r`
    <div class="so-answers">
      ${e.map(([t,i])=>!i||typeof i!="object"?null:i.type==="noul"?os(t,i):i.type==="choice"?ls(t,i):i.type==="score"?cs(t,i):null)}
    </div>
  `:null}function hs(s){let e=/```json\n?([\s\S]*?)```/.exec(s.content||"");if(!e)return null;let t;try{t=JSON.parse(e[1])}catch{return null}let i=ds(t);return i?r`
    <div class="msg-body-inner msg-body-inner--dom">
      ${i}
      <details class="msg-system-details so-raw-details">
        <summary class="msg-system-summary">Raw JSON</summary>
        <pre class="msg-code-block"><code class="language-json">${JSON.stringify(t,null,2)}</code></pre>
      </details>
    </div>
  `:null}function Tt(s){if(!s)return r`<div class="empty">No request selected.</div>`;if(!s.messageList?.length)return s.endpointType==="audio"&&s.audio?.path?r`
        <div class="message-thread">
          <div class="audio-preview">
            <audio controls preload="metadata" src=${`/admin/audio/${s.requestId}`}></audio>
          </div>
        </div>
      `:r`<div class="preview-box">
      ${Ee(s)||"No preview available."}
    </div>`;let e=s.endpointType==="systemone",t=s.messageList,i=s.status==="waiting"||s.status==="running";return r`
    <div class="message-thread">
      ${s.endpointType==="audio"&&s.audio?.path?r`
            <div class="msg msg--user">
              <div class="msg-header">
                <span class="msg-avatar msg-avatar--user">U</span>
                <span class="msg-role">${mt.user??"User"}</span>
                <span class="msg-index">#0</span>
              </div>
              <div class="msg-body">
                <div class="audio-preview">
                  <audio controls preload="metadata" src=${`/admin/audio/${s.requestId}`}></audio>
                </div>
              </div>
            </div>
          `:""}
      ${t.map((n,a)=>{let o=a===t.length-1,l=i&&o&&n.role==="assistant";return r`
          <div class="msg msg--${n.role}">
            <div class="msg-header">
              <span class="msg-avatar msg-avatar--${n.role}">
                ${n.role==="tool"?r`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z"/></svg>`:n.role.charAt(0).toUpperCase()}
              </span>
              <span class="msg-role">
                ${mt[n.role]??n.role}
              </span>
              ${n.name?r`<span class="msg-fn-name">${n.name}</span>`:""}
              <span class="msg-index">#${a+1}</span>
            </div>
            <div class="msg-body">
              ${e&&n.role==="assistant"?hs(n)??pt(n,t,l):pt(n,t,l)}
            </div>
          </div>
        `})}
    </div>
  `}var Ce=class extends y{static properties={node:{attribute:!1},query:{attribute:!1},forcedModel:{attribute:!1},cloudUsage:{attribute:!1},_removing:{state:!0},_removeError:{state:!0},_waking:{state:!0},_wakeError:{state:!0},_wakeSuccess:{state:!0},_cloudAvailable:{state:!0},_cloudLoading:{state:!0},_cloudError:{state:!0},_cloudMutating:{state:!0},_collapsed:{state:!0},_searchCollapsed:{state:!0},_forcingModel:{state:!0},_forceError:{state:!0},_togglingModel:{state:!0}};constructor(){super(),this.node=null,this.query="",this._searchCollapsed=!1,this.forcedModel=null,this.cloudUsage=null,this._removing=!1,this._removeError="",this._waking=!1,this._wakeError="",this._wakeSuccess=!1,this._cloudAvailable=[],this._cloudLoading=!1,this._cloudError="",this._cloudMutating=!1,this._collapsed=!1,this._forcingModel="",this._forceError="",this._togglingModel="",this._lastKnownModels={},this._collapseInitialized=!1}_toggleCollapsed(){this.query?this._searchCollapsed=!this._searchCollapsed:this._collapsed=!this._collapsed}createRenderRoot(){return this}willUpdate(e){e.has("query")&&(this._searchCollapsed=!1),e.has("node")&&this.node&&!this._collapseInitialized&&(this._collapseInitialized=!0,this._collapsed=!this.node.reachable)}connectedCallback(){super.connectedCallback(),this.node?.cloud&&this._fetchCloudAvailable()}async _onRemove(){if(!(this._removing||!this.node)&&globalThis.confirm(`Remove ${this.node.host} from inventory?`)){this._removing=!0,this._removeError="";try{let e=await fetch(`/admin/inventory/nodes/${encodeURIComponent(this.node.host)}`,{method:"DELETE"});if(!e.ok){let t=await e.json().catch(()=>({}));throw new Error(t.error??e.statusText)}this.dispatchEvent(new CustomEvent("node-removed",{bubbles:!0,composed:!0,detail:{host:this.node.host}}))}catch(e){this._removeError=e.message,setTimeout(()=>{this._removeError=""},4e3)}finally{this._removing=!1}}}async _onWake(){if(!(this._waking||!this.node)){this._waking=!0,this._wakeError="",this._wakeSuccess=!1;try{let e=await fetch(`/admin/inventory/nodes/${encodeURIComponent(this.node.host)}/wake`,{method:"POST"});if(!e.ok){let t=await e.json().catch(()=>({}));throw new Error(t.error??e.statusText)}this._wakeSuccess=!0,setTimeout(()=>{this._wakeSuccess=!1},5e3),this.dispatchEvent(new CustomEvent("node-wake-triggered",{bubbles:!0,composed:!0,detail:{host:this.node.host}}))}catch(e){this._wakeError=e.message,setTimeout(()=>{this._wakeError=""},5e3)}finally{this._waking=!1}}}async _fetchCloudAvailable(){this._cloudLoading=!0,this._cloudError="";try{let e=await fetch("/admin/cloud/models");if(!e.ok)throw new Error((await e.json().catch(()=>({}))).error??e.statusText);let t=await e.json();this._cloudAvailable=t.available??[]}catch(e){this._cloudError=e.message}finally{this._cloudLoading=!1}}async _addModel(e){if(!(!e||this._cloudMutating)){this._cloudMutating=!0;try{let t=await fetch("/admin/cloud/models",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:e})});if(!t.ok)throw new Error((await t.json().catch(()=>({}))).error??t.statusText);await this._fetchCloudAvailable()}catch(t){this._cloudError=t.message,setTimeout(()=>{this._cloudError=""},4e3)}finally{this._cloudMutating=!1}}}async _removeModel(e){if(!this._cloudMutating&&globalThis.confirm(`Remove ${e} from the cloud node?`)){this._cloudMutating=!0;try{let t=await fetch(`/admin/cloud/models/${encodeURIComponent(e)}`,{method:"DELETE"});if(!t.ok)throw new Error((await t.json().catch(()=>({}))).error??t.statusText);await this._fetchCloudAvailable()}catch(t){this._cloudError=t.message,setTimeout(()=>{this._cloudError=""},4e3)}finally{this._cloudMutating=!1}}}_onDropdownChange(e){let t=e.target.value;t&&(e.target.value="",this._addModel(t))}async _toggleDisabled(e,t){if(!(this._togglingModel||!this.node)){this._togglingModel=e;try{let i=await fetch(`/admin/inventory/nodes/${encodeURIComponent(this.node.host)}/models/${encodeURIComponent(e)}`,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({disabled:!t})});if(!i.ok){let n=await i.json().catch(()=>({}));throw new Error(n.error??i.statusText)}this.dispatchEvent(new CustomEvent("model-disabled-changed",{bubbles:!0,composed:!0,detail:{host:this.node.host,name:e,disabled:!t}}))}catch(i){this._forceError=i.message,setTimeout(()=>{this._forceError=""},4e3)}finally{this._togglingModel=""}}}async _forceModel(e){if(!this._forcingModel){this._forcingModel=e,this._forceError="";try{let t=await fetch("/admin/force-model",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({model:e})}),i=await t.json().catch(()=>({}));if(!t.ok)throw new Error(i.error??t.statusText);this.dispatchEvent(new CustomEvent("force-model-set",{bubbles:!0,composed:!0,detail:{model:i.model,expiresAt:i.expiresAt}}))}catch(t){this._forceError=t.message,setTimeout(()=>{this._forceError=""},4e3)}finally{this._forcingModel=""}}}async _cancelForceModel(){if(!this._forcingModel){this._forcingModel="__cancel__";try{let e=await fetch("/admin/force-model",{method:"DELETE"});if(!e.ok)throw new Error(e.statusText);this.dispatchEvent(new CustomEvent("force-model-cleared",{bubbles:!0,composed:!0}))}catch(e){this._forceError=e.message,setTimeout(()=>{this._forceError=""},4e3)}finally{this._forcingModel=""}}}_renderCloudFooter(e){let t=this.cloudUsage,i=o=>o>=90?"danger":o>=70?"warn":"",n=this._cloudAvailable.filter(o=>!e.has(o.name)).sort((o,l)=>o.name.localeCompare(l.name)),a=this._cloudLoading?"Loading models\u2026":n.length===0?"No more models available":"+ Add cloud model\u2026";return r`
      <div class="cloud-usage-footer">
        <div class="cloud-add-wrap">
          ${this._cloudError?r`<span class="cloud-add-error">${this._cloudError}</span>`:""}
          <select
            class="cloud-add-select"
            aria-label="Add cloud model"
            ?disabled=${this._cloudMutating||this._cloudLoading}
            @change=${this._onDropdownChange}
          >
            <option value="">${a}</option>
            ${n.map(o=>r`<option value=${o.name}>${o.name}</option>`)}
          </select>
        </div>
        ${t?r`
              <div class="cloud-usage-bars">
                <div class="usage-bar-row">
                  <span class="usage-label">Session</span>
                  <div class="usage-track">
                    <div
                      class="usage-fill ${i(t.sessionPct)}"
                      style="width:${t.sessionPct}%"
                    ></div>
                  </div>
                  <span class="usage-pct ${i(t.sessionPct)}"
                    >${t.sessionPct}%</span
                  >
                  <span class="usage-reset muted"
                    >↺ ${$.countdown(t.sessionResetMs)}</span
                  >
                </div>
                <div class="usage-bar-row">
                  <span class="usage-label">Weekly</span>
                  <div class="usage-track">
                    <div
                      class="usage-fill ${i(t.weeklyPct)}"
                      style="width:${t.weeklyPct}%"
                    ></div>
                  </div>
                  <span class="usage-pct ${i(t.weeklyPct)}"
                    >${t.weeklyPct}%</span
                  >
                  <span class="usage-reset muted"
                    >↺ ${$.countdown(t.weeklyResetMs)}</span
                  >
                </div>
              </div>
            `:""}
      </div>
    `}_renderModelTable(e,{isCloud:t,isEmbedding:i,isDecision:n}){if(e.length===0)return"";let a=i?"Dim":n?"OPTS":"TPS",o=i?"Embedding":n?"Decision":"Chat",l=[t?"cloud-table":"",i?"embed-table":""].filter(Boolean).join(" ");return r`
      <div class="models-wrap">
        <table class="${l}" aria-label="${o} models on ${this.node.host}">
          <colgroup>
            <col class="c-model" />
            ${t?"":r`<col class="c-size" />`}
            <col class="c-params" />
            <col class="c-ctx" />
            <col class="c-latency" />
            <col class="c-tps" />
            <col class="c-reqs" />
            <col class="c-lastused" />
            <col class="c-action" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Model</th>
              ${t?"":r`<th scope="col">Size</th>`}
              <th scope="col">Params</th>
              <th scope="col">Ctx</th>
              <th scope="col" title="Time to first token (EMA over recent requests)">TTFT</th>
              <th scope="col"
                title=${n?"Max SystemOne choice criteria per question, learned from upstream caps":"Decoding speed (tokens/s), excluding model load"}
                >${a}</th
              >
              <th scope="col">Req/Fails</th>
              <th scope="col">Last used</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${e.map(c=>this._renderModelRow(c,{isCloud:t,isEmbedding:i,isDecision:n,tpsHeader:a}))}
          </tbody>
        </table>
      </div>
    `}_renderModelRow(e,{isCloud:t,isEmbedding:i,isDecision:n,tpsHeader:a}){return r`
      <tr
        class="${e.activeRequests>0?"model-active":""} ${e.disabled?"model-disabled":""} ${this.forcedModel===e.name?"model-forced":""}"
      >
        <th scope="row" class="td-model">
          <div class="model-name">
            ${this.forcedModel===e.name?r`<span
                  class="model-forced-pin"
                  title="Pinned for next request"
                  >▶</span
                >`:""}
            ${e.activeRequests>0?r`<span
                  class="model-active-dot"
                  title="${e.activeRequests} request(s) running"
                ></span>`:""}
            ${e.name}
          </div>
          <div class="model-info">
            ${e.family?r`<span class="model-fam">${e.family}</span>`:""}
            ${_t(e.profile)}
            ${e.disabled?r`<span class="cap">Disabled</span>`:""}
          </div>
        </th>
        ${t?"":r`<td class="mono" data-label="Size">${$.bytes(e.size)}</td>`}
        <td class="mono" data-label="Params">${$.params(e.profile?.parameters)}</td>
        <td class="mono" data-label="Context">${$.ctx(e.profile?.contextLength)}</td>
        <td data-label="TTFT">
          <span class="mono ${ce(e.recentTtft)}"
            title="Time to the first token of a streamed response">${$.duration(e.recentTtft||null)}</span>
        </td>
        <td class="mono" data-label=${a}>
          ${(()=>{if(i)return e.profile?.embeddingDim||"\u2014";if(n){let o=e.systemoneMaxCriteria||0;return r`<span class="mono ${o?"":"muted"}"
                >${o?`\u2264${o}`:"\u2014"}</span
              >`}return r`<span
                class="mono ${$.tps(e.recentTps)==="\u2014"?"muted":""}"
                title="Decoding speed (tokens/s), excluding model load"
                >${$.tps(e.recentTps)}</span
              >`})()}
        </td>
        <td class="mono" data-label="Req/Fails">
          ${e.totalRequests||0}<span class="muted">/</span
          ><span class="${e.failures>0?"bad":"muted"}"
            >${e.failures||0}</span
          >
        </td>
        <td
          class="mono muted" data-label="Last used"
          title="${e.lastRoutedAt?new Date(e.lastRoutedAt).toLocaleString():"Never used"}"
        >
          ${$.ago(e.lastRoutedAt)}
        </td>
        <td class="td-action">
          <div class="td-action-inner">
            ${i?"":r`
                  <button
                    class="btn-force-model ${this.forcedModel===e.name?"is-active":""}"
                    title="${this.forcedModel===e.name?"Cancel force override for "+e.name:"Force "+e.name+" for the next request"}"
                    ?disabled=${!this.node.reachable||e.disabled||this._forcingModel!==""}
                    @click=${()=>this.forcedModel===e.name?this._cancelForceModel():this._forceModel(e.name)}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <line x1="12" y1="6" x2="21" y2="6" />
                      <line x1="12" y1="12" x2="21" y2="12" />
                      <line x1="12" y1="18" x2="21" y2="18" />
                      <path d="M4 14 V 9 a 3 3 0 0 1 3 -3 h 5" />
                      <polyline points="9 3 12 6 9 9" />
                    </svg>
                    <span>${this.forcedModel===e.name?"Cancel":"Use next"}</span>
                  </button>
                `}
            <button
              class="btn-toggle-disabled"
              title="${e.disabled?"Enable "+e.name+" on this node":"Disable "+e.name+" on this node (router will skip it)"}"
              ?disabled=${this._togglingModel===e.name}
              @click=${()=>this._toggleDisabled(e.name,!!e.disabled)}
              style="${t?"display:none":""}"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="currentColor"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                ${e.disabled?Se`<polygon points="7 4 20 12 7 20 7 4" />`:Se`<rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" />`}
              </svg>
              <span>${e.disabled?"Enable":"Disable"}</span>
            </button>
            ${t?r`
                  <button
                    class="btn-cloud-remove"
                    title="Remove ${e.name} from cloud node"
                    ?disabled=${this._cloudMutating}
                    @click=${()=>this._removeModel(e.name)}
                  >
                    ${v("close",15)} <span>Remove</span>
                  </button>
                `:""}
          </div>
        </td>
      </tr>
    `}render(){if(!this.node)return r``;let e=this.node.models||{};this.node.reachable&&Object.keys(e).length>0&&(this._lastKnownModels=e);let t=Object.keys(e).length>0?e:this._lastKnownModels,i=Object.values(t),n=this.node.host.replace(/^https?:\/\//,""),a=this.node.host.toLowerCase().includes(this.query),o=a?i:i.filter(w=>w.name.toLowerCase().includes(this.query));this.hidden=!a&&!o.length;let l=this.query?this._searchCollapsed:this._collapsed,c=o.filter(w=>!w.profile?.isEmbedding&&!w.profile?.supportsDecision),d=o.filter(w=>w.profile?.supportsDecision&&!w.profile?.isEmbedding),p=o.filter(w=>w.profile?.isEmbedding),h=!!this.node.cloud,m=new Set(i.map(w=>w.name)),u=this.cloudUsage?.plan??null,f=!this.node.reachable&&!!this.node.mac&&!h,b=u?`Cloud \xB7 ${u}`:"Cloud",q=u==="Max"?"b-purple":u==="Pro"?"b-green":"b-blue";return r`
      <div class="node-card">
        <div class="node-header">
          <button
            class="node-summary"
            type="button"
            aria-expanded=${!l}
            @click=${this._toggleCollapsed}
          >
            <div class="node-title">
              ${v(h?"cloud":"nodes",19)}
              <span class="node-host">${n}</span>
            </div>
            <div class="node-badges">
              ${h?r`<span class="badge ${q}"
                    >${b}</span
                  >`:""}
              <span class="badge node-state ${this.node.reachable?"b-green":"b-red"}">
                ${this.node.reachable?"Online":"Offline"}
              </span>
              ${h&&this.node.activeRequests>0?r`<span class="badge b-blue"
                    >${this.node.activeRequests} active</span
                  >`:""}
              ${Number.isFinite(this.node.maxConcurrentRequests)?r`<span
                    class="badge ${this.node.atCapacity?"b-red":""}"
                  >
                    ${this.node.activeRequests||0}/${this.node.maxConcurrentRequests} active
                  </span>`:""}
              <span class="badge">
                ${o.length} model${o.length===1?"":"s"}
              </span>
            </div>
          </button>

          <div class="node-actions">
            ${f?r`
                  <button
                    class="node-action-btn node-action-wake ${this._waking?"waking":""} ${this._wakeSuccess?"wake-ok":""}"
                    title="Send Wake-on-LAN magic packet to ${this.node.mac}"
                    aria-label="Wake node"
                    ?disabled=${this._waking}
                    @click=${this._onWake}
                  >
                    ${this._waking?r`<span class="node-action-spinner"></span>`:r`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>`}
                  </button>
                `:""}
            ${h?"":r`
                  <button
                    class="node-action-btn node-action-remove"
                    title="Remove node from inventory"
                    aria-label="Remove node"
                    ?disabled=${this._removing}
                    @click=${this._onRemove}
                  >
                    ${this._removing?r`<span class="node-action-spinner"></span>`:r`<svg
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <polyline points="3 6 5 6 21 6" />
                          <path
                            d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"
                          />
                          <path d="M10 11v6M14 11v6" />
                          <path d="M9 6V4h6v2" />
                        </svg>`}
                  </button>
                `}
            <button
              aria-expanded=${!l}
              class="node-action-btn node-action-collapse"
              type="button"
              aria-label=${l?"Expand node":"Collapse node"}
              @click=${this._toggleCollapsed}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
                style="transition: transform 0.2s; transform: rotate(${l?"-90deg":"0deg"})"
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          </div>
        </div>

        ${this._wakeError||this._removeError||this._wakeSuccess?r`<div role="status" class="node-feedback ${this._wakeSuccess?"green":"red"}">
              ${this._wakeError||this._removeError||"Wake packet sent"}
            </div>`:""}
        ${l?"":r`
              ${this._forceError?r`<div role="alert" class="node-feedback red">
                    ${this._forceError}
                  </div>`:""}
              ${o.length===0&&!h?r`
                    <div class="node-empty-state">
                      ${v("models",24)}
                      <span class="node-empty-text">No models discovered</span>
                      <span class="node-empty-sub">
                        ${this.node.reachable?"Node online but no models loaded.":"Node offline."}
                      </span>
                    </div>
                  `:r`
                    ${c.length>0?this._renderModelTable(c,{isCloud:h,isEmbedding:!1,isDecision:!1}):""}
                    ${d.length>0?r`
                          <div class="models-section-header">
                            Decision models
                          </div>
                          ${this._renderModelTable(d,{isCloud:h,isEmbedding:!1,isDecision:!0})}
                        `:""}
                    ${p.length>0?r`
                          <div class="models-section-header">
                            Embedding models
                          </div>
                          ${this._renderModelTable(p,{isCloud:h,isEmbedding:!0})}
                        `:""}
                  `}
              ${h?this._renderCloudFooter(m):""}
            `}
      </div>
    `}};globalThis.customElements.define("node-card",Ce);async function qt(s){if(globalThis.confirm("Terminate this request?"))try{await fetch(`/admin/requests/${encodeURIComponent(s)}`,{method:"DELETE"})}catch{}}var Me={All:()=>!0,Running:s=>s.status==="running",Waiting:s=>s.status==="waiting",Failed:s=>s.status==="failed"||s.status==="rejected"},us={audio:"audio",embeddings:"models",completions:"text",systemone:"activity"};function xe(s){return s.queueWaitMs+s.executionTimeMs||s.latency||0}var Te=class extends y{static properties={requests:{attribute:!1},selectedRequestId:{attribute:!1},drawerOpen:{type:Boolean},collapsed:{state:!0},page:{state:!0},pageSize:{type:Number},showPreviews:{type:Boolean},filter:{state:!0}};constructor(){super(),this.pageSize=le,this.showPreviews=!0,this.requests=[],this.selectedRequestId=null,this.drawerOpen=!1,this.collapsed=!1,this.page=0,this.filter="All"}createRenderRoot(){return this}handleSelect(e){this.dispatchEvent(new CustomEvent("request-selected",{detail:{requestId:e},bubbles:!0,composed:!0}))}setFilter(e){this.filter=e,this.collapsed=!1,this.page=0}renderRequestRow(e){let{status:t,requestId:i,endpointType:n,createdAt:a,finishedAt:o}=e,l=t==="running"||t==="waiting",c=l?Math.max(0,Date.now()-(a||Date.now())):xe(e),d={success:"green",waiting:"yellow",running:"blue"}[t]||"red",p=this.drawerOpen&&this.selectedRequestId===i,h=yt(e),m=wt(e),u=bt(e),f=e.requestedModel||"auto";return r`
      <div class="request-row ${p?"active":""}">
        <button class="request-row-main" type="button" aria-haspopup="dialog"
          @click=${()=>this.handleSelect(i)}>
          <span class="endpoint">
            ${v(us[n]||"chat",16)}
            ${Ae(n)}
          </span>
          <span class="request-route">
            ${u!=="\u2014"&&u!==f?r`<span class="muted">${f}</span>${v("arrow",15)}`:""}
            <span>${u==="\u2014"?f:u}</span>
            ${$t(e)?r`<span class="cloud-note">${v("cloud",15)} Cloud</span>`:""}
          </span>
          <span class="request-meta ${h?"red":"muted"}">
            ${h||r`
              ${m.map(b=>r`<span>${b}</span>`)}
              ${this.showPreviews?r`<span class="request-preview">${Ee(e)}</span>`:""}
            `}
          </span>
          <span class="badge status-badge b-${d}">${$.status(t)}</span>
          <span class="timing">
            ${c>0?r`<span>${v("clock",13)} ${$.duration(c)}</span>`:""}
            <span class="muted">${$.ago(o||a)}</span>
          </span>
          ${l?"":r`<span class="request-open">${v("right",17)}</span>`}
        </button>
        ${l?r`
          <button class="request-terminate-btn" type="button" title="Terminate request"
            aria-label="Terminate ${f} request"
            @click=${()=>qt(i)}>
            ${v("close")}
          </button>`:""}
      </div>
    `}renderEmpty(){return this.filter!=="All"?r`
      <div class="empty">
        <strong>No ${this.filter.toLowerCase()} requests</strong>
        <button @click=${()=>this.setFilter("All")}>Show all requests</button>
      </div>
    `:r`
      <div class="empty requests-empty">
        <svg viewBox="0 0 220 68" width="220" height="68" fill="none" aria-hidden="true">
          <defs>
            <pattern id="grid" width="10" height="10" patternUnits="userSpaceOnUse">
              <circle cx="5" cy="5" r="1" fill="#8096a7" />
            </pattern>
            <linearGradient id="wave">
              <stop stop-color="currentColor" stop-opacity="0" />
              <stop offset=".42" stop-color="currentColor" />
              <stop offset=".58" stop-color="currentColor" />
              <stop offset="1" stop-color="currentColor" stop-opacity="0" />
            </linearGradient>
          </defs>
          <rect width="220" height="68" fill="url(#grid)" opacity=".25" />
          <path d="M0 35H70l6-9 10 18 15-35 15 50 12-36 8 19 6-7H220"
            stroke="url(#wave)" stroke-width="2.5" stroke-linejoin="round" />
        </svg>
        <strong>No requests yet</strong>
        <p>Requests will appear here as the router receives them.</p>
      </div>
    `}willUpdate(e){if(e.has("requests")||e.has("pageSize")){let t=this.requests.filter(Me[this.filter]).length;this.page=Math.min(this.page,Math.max(0,Math.ceil(t/this.pageSize)-1))}}render(){let e=this.requests.filter(Me[this.filter]),t=Math.max(1,Math.ceil(e.length/this.pageSize)),i=this.page*this.pageSize,n=e.slice(i,i+this.pageSize);return r`
      <section class="requests-shell panel" aria-labelledby="request-title">
        <div class="requests-head">
          <h2 id="request-title">
            <button type="button" aria-expanded=${!this.collapsed}
              @click=${()=>{this.collapsed=!this.collapsed}}>
              ${v("history",20)} Recent requests ${v("down",17)}
            </button>
          </h2>
          <div class="request-filters" role="group" aria-label="Filter requests by status">
            ${Object.entries(Me).map(([a,o])=>r`
              <button type="button" aria-pressed=${a===this.filter}
                @click=${()=>this.setFilter(a)}>
                ${a} <span>${this.requests.filter(o).length}</span>
              </button>`)}
          </div>
        </div>
        ${this.collapsed?"":r`
          <div class="request-list">
            ${n.length?re(n,a=>a.requestId,a=>this.renderRequestRow(a)):this.renderEmpty()}
          </div>
          ${t>1?r`
            <div class="request-pager">
              <span>${i+1}–${i+n.length} of ${e.length}</span>
              <button type="button" aria-label="Previous page"
                ?disabled=${this.page===0} @click=${()=>this.page--}>${v("left")}</button>
              <span aria-live="polite">Page ${this.page+1} of ${t}</span>
              <button type="button" aria-label="Next page"
                ?disabled=${this.page===t-1} @click=${()=>this.page++}>${v("right")}</button>
            </div>`:""}
        `}
      </section>
    `}};globalThis.customElements.define("request-panel",Te);var ps=new Set(["auto","auto-fast","auto-think","auto-local"]);function ms(s){let e,t;function i(){e=null,s.style.translate=""}s.addEventListener("pointerdown",n=>{if(n.pointerType==="mouse"||t)return;if(!n.isPrimary)return i();if(n.button!==0||n.target.closest("audio")||n.clientX<s.getBoundingClientRect().left)return;let a=n.target.closest(".rd-matrix-wrap, .msg-code-block code, .msg-tool-call-args");a&&a.scrollWidth>a.clientWidth||(e={id:n.pointerId,x:n.clientX,y:n.clientY})}),s.addEventListener("pointermove",n=>{if(e?.id!==n.pointerId)return;let a=n.clientX-e.x,o=Math.abs(n.clientY-e.y);if(!e.dragging){if(Math.max(Math.abs(a),o)<10)return;if(a<o*1.5||a<=0)return i();s.setPointerCapture(n.pointerId),e.dragging=!0}s.style.translate=`${Math.max(0,a)}px`}),s.addEventListener("pointerup",n=>{if(e?.id!==n.pointerId)return;if(!e.dragging)return i();let a=n.clientX-e.x,o=Math.abs(n.clientY-e.y),l=a>=72&&a>o*1.5,c=s.style.translate;if(i(),globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches){l&&s.close();return}t=s.animate([{translate:c},{translate:l?"100%":"0px"}],{duration:160,easing:"ease-out",fill:"forwards"}),t.onfinish=()=>{l&&s.close(),t.cancel(),t=null}}),s.addEventListener("pointercancel",i),s.addEventListener("lostpointercapture",n=>{n.target===s&&i()}),s.addEventListener("close",()=>{t?.cancel(),t=null,i()})}var qe=class extends y{static properties={open:{type:Boolean},request:{attribute:!1},toggledCandidates:{state:!0},conversation:{state:!0}};constructor(){super(),this.open=!1,this.request=null,this.toggledCandidates=new Set,this.conversation=!1}willUpdate(e){e.has("open")&&this.open&&(this.toggledCandidates=new Set,this.conversation=!1)}updated(e){if(e.has("open")){let i=this.querySelector("dialog");this.open?i.showModal():i.close()}let t=this.conversation&&e.has("request")&&!e.get("request")?.messageList?.length&&this.request?.messageList?.length;if(this.open&&(e.has("open")||e.has("conversation")||t)){let i=this.querySelector(".drawer-body");i.scrollTop=this.conversation?i.scrollHeight:0}this.open&&this.request&&this.conversation&&this.dispatchEvent(new Event("syntax-highlight",{bubbles:!0,composed:!0}))}createRenderRoot(){return this}firstUpdated(){let e=this.querySelector("dialog");if(ms(e),"closedBy"in e)return;let t=n=>n.clientX<e.getBoundingClientRect().left,i=!1;e.addEventListener("pointerdown",n=>{i=t(n)}),e.addEventListener("pointerup",n=>{i&&t(n)&&e.close()})}emitClose(){this.dispatchEvent(new CustomEvent("drawer-close",{bubbles:!0,composed:!0}))}async handleTerminate(){this.request&&await qt(this.request.requestId)}candidateKey(e,t){return`${e}@${t}`}toggleCandidate(e){let t=new Set(this.toggledCandidates);t.has(e)?t.delete(e):t.add(e),this.toggledCandidates=t}buildRoutingPath(e,t){let i=new Set,n=e.map(o=>{let l=t.findIndex((d,p)=>!i.has(p)&&d.modelName===o.modelName&&d.nodeHost===o.nodeHost),c=l!==-1?t[l]:null;return l!==-1&&i.add(l),{candidate:o,attempt:c}}),a=t.filter((o,l)=>!i.has(l)).map(o=>({candidate:null,attempt:o}));return[...n,...a]}renderCandidateCard({candidate:e,attempt:t},i){let n=e?.modelName??t?.modelName??"\u2014",a=e?.nodeHost??t?.nodeHost??"",o=e?.score??null,l=this.request?.status,d=i&&(l==="waiting"||l==="running")?l:t?.status??(i?l??null:null),p=this.candidateKey(n,a),h=!!e?.rationale?.factors?.length,m=h&&i!==this.toggledCandidates.has(p),u="b-muted",f="Skipped";i?d==="success"?(u="b-green",f="Success"):d==="running"?(u="b-blue",f="Running"):d==="waiting"?(u="b-yellow",f="Waiting"):d?(u="b-red",f=$.status(d)):(u="b-blue",f="Selected"):d&&(d==="success"?(u="b-green",f="Success"):d==="capacity"?(u="b-yellow",f="Capacity"):(u="b-red",f=$.status(d)));let b=e?.rationale?.ranking,q=b&&b.rank>1&&b.gap<0?r`<span class="rd-neg cand-gap" title="Deficit to the top-ranked candidate">−${Math.abs(b.gap).toFixed(1)}</span>`:"";return r`
      <div class="cand-card ${i?"winner":""} ${m?"open":""}">
        <button type="button" class="cand-header" ?disabled=${!h}
          aria-expanded=${m}
          @click=${()=>this.toggleCandidate(p)}>
          <span class="cand-line1">
            <span class="cand-model mono">${n}</span>
            <span class="badge ${u}">${f}</span>
          </span>
          <span class="cand-line2">
            <span class="cand-ip">${a}</span>
            <span class="cand-meta">
              ${o!==null?r`<span class="cand-score-label">score</span>
                       <span class="cand-score-val ${i?"winner":""}">${o.toFixed(1)}</span>`:""}
              ${q}
              ${h?r`<span class="cand-expand">${v("right",16)}</span>`:""}
            </span>
          </span>
        </button>
        <div class="cand-detail">
          ${m?Mt(e,this.request?.candidates?.[0],t):""}
        </div>
      </div>
    `}renderMissingModelCard(e){return r`
      <div class="cand-card" style="opacity:0.6">
        <div class="cand-header" style="cursor:default">
          <div class="cand-line1">
            <span class="cand-model mono">${e}</span>
            <span class="badge b-red">Not found</span>
          </div>
          <div class="cand-line2">
            <span class="cand-ip muted">originally requested — rerouted to auto</span>
          </div>
        </div>
      </div>
    `}renderLatencyTimeline(e){if(!e)return"";let t=xe(e);if(t<=0)return"";let i=[],n=Math.max(0,e.queueWaitMs||0),a=Math.max(0,e.modelLoadMs||0),o=Math.max(0,t-n-a),l=(c,d,p)=>{if(d<=0||t<=0)return;let h=Math.max(2,d/t*100);i.push({label:c,value:d,pct:h,color:p})};return l("Routing",n,"var(--accent)"),l("Load",a,"var(--warning, #f59e0b)"),l("Exec",o,"var(--success, #10b981)"),i.length===0?"":r`
      <div class="latency-timeline" title="Routing + Load + Exec = Total time">
        ${i.map(c=>r`
            <div
              class="lt-seg"
              style="width:${c.pct}%;background:${c.color}"
              aria-label="${c.label} ${$.duration(c.value)}"
            ></div>
          `)}
      </div>
      <div class="latency-legend">
        ${i.map(c=>r`
            <span class="lt-item"><span class="lt-dot" style="background:${c.color}"></span>${c.label} ${$.duration(c.value)}</span>
          `)}
      </div>
    `}renderRoutingSection(){if(!this.request)return"";let e=this.request.candidates||[],t=this.request.attempts||[];if(!e.length&&!t.length)return"";let i=this.buildRoutingPath(e,t),n=this.request.selectedModel,a=this.request.selectedNode,o=this.request.requestedModel,l=this.request.status==="waiting"||this.request.status==="running",c=n&&o&&n!==o&&!ps.has(o);return r`
      <div class="detail-section">
        <div class="section-title-row">
          <h2>Routing Decision</h2>
          ${i.length>1?r`<span class="section-count">${i.length} candidates</span>`:""}
        </div>
        ${Et(e,this.request.decision)}
        ${Ct(e,e[0]?this.candidateKey(e[0].modelName,e[0].nodeHost):"")}
        <div class="candidate-list">
          ${i.map(({candidate:d,attempt:p},h)=>{let m=d?.modelName??p?.modelName,u=d?.nodeHost??p?.nodeHost,f=n?m===n&&(!a||u===a):l&&h===0;return this.renderCandidateCard({candidate:d,attempt:p},f)})}
          ${c?this.renderMissingModelCard(o):""}
        </div>
      </div>
    `}renderExecutionSection(){if(!this.request)return"";let e=this.request;return r`
      <div class="detail-section">
        <h2>Execution</h2>
        <div class="metadata-compact">
          <div class="metadata-row">
            <div class="metadata-col">
              <div class="metadata-label">Total time</div>
              <div class="metadata-value">
                ${$.duration(xe(e))}
              </div>
              ${this.renderLatencyTimeline(e)}
            </div>
            <div class="metadata-col">
              <div class="metadata-label">Signals</div>
              <div class="metadata-value">
                ${kt(e.analysis||{})}
              </div>
            </div>
          </div>
          <div class="metadata-row">
            <div class="metadata-col">
              <div class="metadata-label">Tokens in</div>
              <div class="metadata-value">${e.tokensPrompt??(e.analysis?.estimatedInputTokens?"~"+e.analysis.estimatedInputTokens:"\u2014")}</div>
            </div>
            <div class="metadata-col">
              <div class="metadata-label">Tokens out</div>
              <div class="metadata-value">${e.tokensGenerated??0}</div>
            </div>
          </div>
          <div class="metadata-row">
            <div class="metadata-col">
              <div class="metadata-label">Input</div>
              <div class="metadata-value">${e.inputSummary||"\u2014"}</div>
              ${e.promptChars>0?r`<span class="muted">${e.promptChars} chars</span>`:""}
            </div>
            <div class="metadata-col">
              <div class="metadata-label">Stream</div>
              <div class="metadata-value">${e.stream?"Yes":"No"}</div>
            </div>
          </div>
        </div>
      </div>
    `}renderActionableInsights(){if(!this.request)return"";let e=!!this.request.abortReason,t=!!this.request.failureCategory,i=!!this.request.retryHint;return!e&&!t&&!i?"":r`
      <div class="detail-section">
        <h2>Insights</h2>
        <div class="detail-list">
          ${e?r`<div class="detail-row">
                <div class="detail-row-main">
                  <div class="detail-row-title">Abort reason</div>
                  <div class="detail-row-sub">${ft(this.request.abortReason)}</div>
                </div>
              </div>`:""}
          ${t?r`<div class="detail-row">
                <div class="detail-row-main">
                  <div class="detail-row-title">Failure category</div>
                  <div class="detail-row-sub">${gt(this.request.failureCategory)}</div>
                </div>
              </div>`:""}
          ${i?r`<div class="detail-row">
                <div class="detail-row-main">
                  <div class="detail-row-title">Recommended action</div>
                  <div class="detail-row-sub">${vt(this.request.retryHint)}</div>
                </div>
              </div>`:""}
        </div>
      </div>
    `}renderRequestDetails(){return this.request?this.conversation?r`<div class="conversation-scroll">${Tt(this.request)}</div>`:r`
      ${this.renderRoutingSection()}
      ${this.renderExecutionSection()}
      ${this.renderActionableInsights()}

      ${this.request.error?r`
            <div class="detail-section error-section">
              <h2>Error</h2>
              <div class="preview-box error-box">${this.request.error}</div>
            </div>
          `:""}
    `:r`<div class="empty">Select a request from the list.</div>`}render(){let e=this.request&&(this.request.status==="running"||this.request.status==="waiting");return r`
      <dialog class="drawer" aria-labelledby="drawer-title" closedby="any"
        @close=${this.emitClose}>
          <div class="drawer-head">
            <div>
              <h1 id="drawer-title" class="drawer-title">Request details</h1>
              <div class="drawer-subtitle">
                ${this.request?`${Ae(this.request.endpointType)} \xB7 ${this.request.requestId}`:"Select a request from the list."}
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:0.5rem">
              ${e?r`<button
                    class="drawer-terminate-btn"
                    type="button"
                    title="Terminate this request"
                    @click=${()=>this.handleTerminate()}
                  >Terminate</button>`:""}
              <button
                class="drawer-close"
                type="button"
                autofocus
                aria-label="Close request details"
                @click=${t=>t.currentTarget.closest("dialog").close()}
              >${v("close",20)}</button>
            </div>
          </div>
          <div class="drawer-switch" role="group" aria-label="Request view">
            <button aria-pressed=${!this.conversation} @click=${()=>{this.conversation=!1}}>
              ${v("activity",16)} Details
            </button>
            <button aria-pressed=${this.conversation} @click=${()=>{this.conversation=!0}}>
              ${v("chat",16)} Conversation
            </button>
          </div>
          <div class="drawer-body">${this.open?this.renderRequestDetails():""}</div>
      </dialog>
    `}};globalThis.customElements.define("unified-request-drawer",qe);var V=(s,e)=>{let t=s._$AN;if(t===void 0)return!1;for(let i of t)i._$AO?.(e,!1),V(i,e);return!0},ue=s=>{let e,t;do{if((e=s._$AM)===void 0)break;t=e._$AN,t.delete(s),s=e}while(t?.size===0)},Rt=s=>{for(let e;e=s._$AM;s=e){let t=e._$AN;if(t===void 0)e._$AN=t=new Set;else if(t.has(s))break;t.add(s),vs(e)}};function fs(s){this._$AN!==void 0?(ue(this),this._$AM=s,Rt(this)):this._$AM=s}function gs(s,e=!1,t=0){let i=this._$AH,n=this._$AN;if(n!==void 0&&n.size!==0)if(e)if(Array.isArray(i))for(let a=t;a<i.length;a++)V(i[a],!1),ue(i[a]);else i!=null&&(V(i,!1),ue(i));else V(this,s)}var vs=s=>{s.type==S.CHILD&&(s._$AP??=gs,s._$AQ??=fs)},pe=class extends C{constructor(){super(...arguments),this._$AN=void 0}_$AT(e,t,i){super._$AT(e,t,i),Rt(this),this.isConnected=e._$AU}_$AO(e,t=!0){e!==this.isConnected&&(this.isConnected=e,e?this.reconnected?.():this.disconnected?.()),t&&(V(this,e),ue(this))}setValue(e){if(ie(this._$Ct))this._$Ct._$AI(e,this);else{let t=[...this._$Ct._$AH];t[this._$Ci]=e,this._$Ct._$AI(t,this,0)}}disconnected(){}reconnected(){}};var Ot=()=>new Oe,Oe=class{},Re=new WeakMap,Pt=I(class extends pe{render(s){return g}update(s,[e]){let t=e!==this.G;return t&&this.G!==void 0&&this.rt(void 0),(t||this.lt!==this.ct)&&(this.G=e,this.ht=s.options?.host,this.rt(this.ct=s.element)),g}rt(s){if(this.isConnected||(s=void 0),typeof this.G=="function"){let e=this.ht??globalThis,t=Re.get(e);t===void 0&&(t=new WeakMap,Re.set(e,t)),t.get(this.G)!==void 0&&this.G.call(this.ht,void 0),t.set(this.G,s),s!==void 0&&this.G.call(this.ht,s)}else this.G.value=s}get lt(){return typeof this.G=="function"?Re.get(this.ht??globalThis)?.get(this.G):this.G?.value}disconnected(){this.lt===this.ct&&this.rt(void 0)}reconnected(){this.rt(this.ct)}});var Pe=I(class extends C{constructor(s){if(super(s),s.type!==S.PROPERTY&&s.type!==S.ATTRIBUTE&&s.type!==S.BOOLEAN_ATTRIBUTE)throw Error("The `live` directive is not allowed on child or event bindings");if(!ie(s))throw Error("`live` bindings can only contain a single expression")}render(s){return s}update(s,[e]){if(e===_||e===g)return e;let t=s.element,i=s.name;if(s.type===S.PROPERTY){if(e===t[i])return _}else if(s.type===S.BOOLEAN_ATTRIBUTE){if(!!e===t.hasAttribute(i))return _}else if(s.type===S.ATTRIBUTE&&t.getAttribute(i)===e+"")return _;return ne(s),e}});var W="wolper.dashboard.v1",Ne="ollama-router.dashboard.v1",me={requestsPerPage:le,showRequestPreviews:!0,showOfflineNodes:!0};function Le(){let s;try{s=JSON.parse(localStorage.getItem(W)??localStorage.getItem(Ne))}catch{}return{requestsPerPage:Number.isInteger(s?.requestsPerPage)&&s.requestsPerPage>=1&&s.requestsPerPage<=100?s.requestsPerPage:me.requestsPerPage,showRequestPreviews:typeof s?.showRequestPreviews=="boolean"?s.showRequestPreviews:!0,showOfflineNodes:typeof s?.showOfflineNodes=="boolean"?s.showOfflineNodes:!0}}var T={routing:{title:"Routing",description:"Control how the router handles incoming requests.",icon:"M4 6h9a4 4 0 0 1 4 4v8m-4-4 4 4 4-4M4 18h3a4 4 0 0 0 4-4V6",fields:[{key:"maxConcurrentPerNode",label:"Concurrent requests per node",help:"Maximum simultaneous requests on each local node. Cloud nodes have no cap.",unit:"requests"},{key:"inferenceTimeout",label:"Inference timeout",help:"How long to wait for a response or the next chunk. Set to 0 to disable.",unit:"seconds",scale:1e3,min:0},{key:"adaptiveReasoning",label:"Adaptive reasoning for auto",help:"Estimate effort from up to 2,048 characters of the latest user request. While a local EmbeddingGemma model loads in the background, auto uses the built-in rules. Explicit settings take priority.",toggle:!0},{key:"decisionTimeout",label:"Decision timeout",help:"Use the built-in request analysis if EmbeddingGemma takes longer.",unit:"ms"},{key:"adaptiveContext",label:"Adaptive context",help:"Prefer a suitable loaded context. Local Ollama chat and generate requests can also adjust the window when the client leaves it unset.",toggle:!0},{key:"predictiveRouting",label:"Route by predicted duration",help:"Use estimated completion time in scoring. When off, virtual models still learn from requests and show estimates.",toggle:!0},{key:"fallbackToAuto",label:"Automatic model fallback",help:"Use auto routing when a requested model is unknown.",toggle:!0}]},discovery:{title:"Discovery",description:"Set how often the router checks nodes and searches the network.",icon:"M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM7.8 7.8a6 6 0 0 0 0 8.4m8.4 0a6 6 0 0 0 0-8.4M5 5a10 10 0 0 0 0 14m14 0a10 10 0 0 0 0-14",fields:[{key:"discoveryInterval",label:"Node probe interval",help:"Refresh health and model inventories for known nodes.",unit:"seconds",scale:1e3},{key:"autoDiscover",label:"Automatic network discovery",help:"Scan the local network for Ollama nodes in the background.",toggle:!0},{key:"networkScanInterval",label:"Initial scan interval",help:"Time between automatic scans while looking for a remote node.",unit:"seconds",scale:1e3},{key:"networkScanIntervalActive",label:"Connected scan interval",help:"Time between automatic scans once a remote node is known.",unit:"seconds",scale:1e3}]},display:{title:"Dashboard display",description:"These preferences apply to this browser.",icon:"M3 4h18v13H3zM12 17v4m-5 0h10",fields:[{key:"requestsPerPage",label:"Requests per page",help:"Number of entries on each page of Recent Requests.",unit:"requests",max:100},{key:"showRequestPreviews",label:"Request previews",help:"Show the preview line below each request in the list.",toggle:!0},{key:"showOfflineNodes",label:"Offline nodes",help:"Include unreachable nodes in the dashboard inventory.",toggle:!0}]},installation:{title:"Installation",description:"These values come from the router\u2019s startup configuration.",icon:"M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1"}};function $s(s){return r`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${s}></path></svg>`}function Ue(s,e){let t=s!=null&&!Object.hasOwn(T,s)?"routing":s;return r`<nav class="settings-nav" aria-label="Settings sections">
    ${Object.entries(T).map(([i,n])=>r`<a href=${"#settings/"+i}
      aria-current=${t===i?"page":g}>
      ${$s(n.icon)}<span>${n.title}</span>
      ${e.includes(i)?r`<span class="settings-dirty" title="Unsaved changes" aria-label="Unsaved changes">•</span>`:g}
    </a>`)}
  </nav>`}var Ie=class extends y{static properties={section:{attribute:!1},preferences:{attribute:!1},snapshot:{state:!0},edits:{state:!0},loading:{state:!0},saving:{state:!0},loadError:{state:!0},feedback:{state:!0},fieldErrors:{state:!0}};constructor(){super(),this.section="routing",this.preferences=me,this.edits={},this.feedback={},this.fieldErrors={}}createRenderRoot(){return this}connectedCallback(){super.connectedCallback(),this.load()}async load(){if(!(this.loading||this.saving)){this.loading=!0,this.loadError="";try{let e=await fetch("/admin/settings",{cache:"no-store"});if(!e.ok)throw new Error(`Could not load router settings (HTTP ${e.status}).`);this.snapshot=await e.json()}catch(e){this.loadError=e.message}finally{this.loading=!1}}}get dirtySections(){return Object.keys(T).filter(e=>T[e].fields?.some(t=>Object.hasOwn(this.edits,t.key)))}updated(e){e.has("edits")&&this.dispatchEvent(new CustomEvent("settings-draft-change",{detail:this.dirtySections}))}get active(){return Object.hasOwn(T,this.section)?this.section:"routing"}get values(){return this.active==="display"?this.preferences:this.snapshot?.values}get defaults(){return this.active==="display"?me:this.snapshot?.defaults}rawValue(e,t){return e.toggle?t[e.key]:String(t[e.key]/(e.scale??1))}edit(e,t){let i={...this.edits};t===this.rawValue(e,this.values)?delete i[e.key]:i[e.key]=t,this.edits=i,this.feedback={...this.feedback,[this.active]:""}}checkField(e){let t=e.validationMessage;this.fieldErrors[e.name]!==t&&(this.fieldErrors={...this.fieldErrors,[e.name]:t})}resetDraft(e){for(let t of T[this.active].fields)this.edit(t,this.rawValue(t,e?this.defaults:this.values)),this.fieldErrors={...this.fieldErrors,[t.key]:""}}async save(e){if(e.preventDefault(),this.saving)return;let t=this.active,i={};for(let n of T[t].fields){if(!Object.hasOwn(this.edits,n.key))continue;let a=this.edits[n.key];i[n.key]=n.toggle?a:Math.round(Number(a)*(n.scale??1))}if(Object.keys(i).length){this.saving=!0;try{if(t==="display"){let a={...this.preferences,...i};localStorage.setItem(W,JSON.stringify(a)),this.dispatchEvent(new CustomEvent("preferences-saved",{detail:a}))}else{let a=await fetch("/admin/settings",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(i)});if(!a.ok){let o=await a.json().catch(()=>({}));throw new Error(o.error||`Could not save settings (HTTP ${a.status}).`)}this.snapshot=await a.json()}let n={...this.edits};for(let a of Object.keys(i))delete n[a];this.edits=n,this.feedback={...this.feedback,[t]:"Changes saved."}}catch(n){this.feedback={...this.feedback,[t]:t==="display"?"Could not save preferences to browser storage.":n.message}}finally{this.saving=!1}}}renderField(e){let{key:t,label:i,help:n,toggle:a,unit:o,scale:l=1,min:c=1,max:d=2147483647}=e,p=this.edits[t]??this.rawValue(e,this.values),h=`${t}-help`,m=this.fieldErrors[t];return r`<div class="setting-row">
      <div class="setting-copy"><label for=${t}>${i}</label><p id=${h}>${n}</p></div>
      ${a?r`<input class="setting-switch" id=${t} name=${t} type="checkbox"
        aria-describedby=${h} .checked=${Pe(p)} @input=${u=>this.edit(e,u.target.checked)}>`:r`<div class="setting-number"><input type="number" id=${t} name=${t} .value=${Pe(p)}
          required min=${c/l} max=${d/l} step=${1/l} aria-invalid=${m?"true":"false"}
          aria-describedby=${h+" "+t+"-unit"+(m?" "+t+"-error":"")}
          @invalid=${u=>this.checkField(u.target)} @blur=${u=>this.checkField(u.target)}
          @input=${u=>{this.edit(e,u.target.value),m&&this.checkField(u.target)}}>
          <span id=${t+"-unit"}>${o}</span>
          ${m?r`<small id=${t+"-error"}>${m}</small>`:g}</div>`}
    </div>`}renderPanel(e){if(this.active!=="display"&&(this.loading||this.loadError||!this.snapshot))return r`<div class="settings-placeholder" role="status">${this.loadError||"Loading settings\u2026"}
        ${this.loadError?r`<button type="button" class="settings-button" @click=${this.load}>Retry</button>`:g}</div>`;if(this.active==="installation"){let{port:n,configuredNodes:a,cloudConfigured:o}=this.snapshot.installation;return r`<dl class="installation-list">
        <div><dt>Listening port</dt><dd>${n}</dd></div>
        <div><dt>Configured nodes</dt><dd>${a}</dd></div>
        <div><dt>Ollama Cloud credentials</dt><dd>${o?"Configured":"Not configured"}</dd></div>
      </dl>`}let t=e.fields.some(n=>Object.hasOwn(this.edits,n.key)),i=e.fields.every(n=>(this.edits[n.key]??this.rawValue(n,this.values))===this.rawValue(n,this.defaults));return r`<form aria-labelledby="settings-panel-title" @submit=${this.save}>
      <fieldset ?disabled=${this.saving}><legend class="settings-sr-only">${e.title}</legend>
        ${e.fields.map(n=>this.renderField(n))}
      </fieldset>
      <div class="settings-actions">
        <button type="button" class="settings-reset" ?disabled=${this.saving||i}
          @click=${()=>this.resetDraft(!0)}>Restore defaults</button>
        <button type="button" class="settings-button" ?disabled=${!t||this.saving}
          @click=${()=>this.resetDraft(!1)}>Discard</button>
        <button type="submit" class="settings-button settings-primary" ?disabled=${!t||this.saving}>
          ${this.saving?"Saving\u2026":"Save changes"}</button>
      </div>
      <p class="settings-feedback" role="status">${this.feedback[this.active]||(t?"Unsaved changes":"")}</p>
    </form>`}render(){let e=T[this.active];return r`<div class="settings-wrap">
      <h2 class="settings-title">Settings</h2>
      <div class="settings-layout">
        ${Ue(this.active,this.dirtySections)}
        <section class="panel settings-panel" aria-labelledby="settings-panel-title">
          <div class="settings-heading"><h3 id="settings-panel-title">${e.title}</h3><p>${e.description}</p></div>
          ${this.renderPanel(e)}
        </section>
      </div>
    </div>`}};customElements.define("settings-view",Ie);var De=class extends y{static properties={section:{attribute:!1},dirtySections:{attribute:!1},scanControls:{attribute:!1},mobile:{state:!0},expanded:{state:!0}};layout=matchMedia("(max-width: 720px)");dialog=Ot();constructor(){super(),this.dirtySections=[],this.expanded=!1}createRenderRoot(){return this}connectedCallback(){super.connectedCallback(),this.mobile=this.layout.matches,this.layout.addEventListener("change",this.onLayoutChange),window.addEventListener("hashchange",this.closeMenu)}disconnectedCallback(){super.disconnectedCallback(),this.layout.removeEventListener("change",this.onLayoutChange),window.removeEventListener("hashchange",this.closeMenu),this.closeMenu()}onLayoutChange=async e=>{let t=this.contains(document.activeElement);this.closeMenu(),this.expanded=!1,this.mobile=e.matches,await this.updateComplete,t&&this.querySelector(".menu-trigger, .header-nav [aria-current]")?.focus()};openMenu(){this.dialog.value.showModal(),this.expanded=!0}closeMenu=()=>{this.dialog.value?.close()};onTouchStart(e){this.startTouch=e.touches.length===1?e.touches[0]:null}onTouchEnd(e){let t=this.startTouch;if(this.startTouch=null,!t||e.touches.length)return;let i=e.changedTouches[0],n=t.clientX-i.clientX;n>60&&n>Math.abs(t.clientY-i.clientY)*2&&(e.cancelable&&e.preventDefault(),this.closeMenu())}render(){let e=this.section!=null,t=r`<nav class="header-nav" aria-label="Main navigation">
      <a class="nav-tab ${e?"":"active"}" href="#dashboard"
        aria-current=${e?g:"page"}>Dashboard</a>
      <a class="nav-tab ${e?"active":""}" href="#settings"
        aria-current=${e?"page":g}>Settings</a>
    </nav>`;return this.mobile?r`
      <button type="button" class="menu-trigger menu-icon-button" aria-label="Open menu"
        aria-controls="mobile-menu" aria-haspopup="dialog" aria-expanded=${String(this.expanded)}
        @click=${this.openMenu}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
      </button>
      <dialog id="mobile-menu" class="mobile-menu" aria-labelledby="mobile-menu-title"
        ${Pt(this.dialog)} @close=${()=>{this.expanded=this.dialog.value?.open??!1}}
        @click=${i=>{(i.target===i.currentTarget||i.target.closest("a[href]"))&&this.closeMenu()}}>
        <div class="menu-sheet" @touchstart=${this.onTouchStart} @touchend=${this.onTouchEnd}
          @touchcancel=${()=>{this.startTouch=null}}>
          <div class="menu-heading">
            <h2 id="mobile-menu-title">Menu</h2>
            <button type="button" class="menu-icon-button" autofocus aria-label="Close menu" @click=${this.closeMenu}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
            </button>
          </div>
          ${t}
          ${Ue(this.section,this.dirtySections)}
          ${this.scanControls}
        </div>
      </dialog>`:r`${t}${e?this.scanControls:g}`}};customElements.define("dashboard-navigation",De);var He=class extends y{static properties={summary:{attribute:!1}};constructor(){super(),this.summary={online:0,totalNodes:0,totalModels:0,totalReqs:0,avgLat:0,avgTps:0}}createRenderRoot(){return this}render(){let{online:e,totalNodes:t,totalModels:i,totalReqs:n,avgLat:a,avgTps:o}=this.summary,l=[["nodes","green","Nodes online","Online",e,r`<small>/ ${t}</small>`],["models","blue","Total models","Models",i],["activity",n?"yellow":"blue","Active requests","Active",n],["latency",ce(a),"Avg. time to first token","Avg. TTFT",a?$.duration(a):"\u2014"],["speed",o?"blue":"muted","Avg. throughput","Avg. speed",$.tps(o),r`<small>tok/s</small>`]];return r`
      <dl class="summary">
        ${l.map(([c,d,p,h,m,u])=>r`
          <div class="stat ${d}">
            <dt title=${p}>
              <span class="stat-icon">${v(c,19)}</span>
              <span class="stat-label">${p}</span>
              <span class="stat-short" aria-hidden="true">${h}</span>
            </dt>
            <dd>${m}${u}</dd>
          </div>
        `)}
      </dl>
    `}};globalThis.customElements.define("dashboard-summary",He);var je=class extends y{static properties={settingsSection:{state:!0},dirtySettingsSections:{state:!0},preferences:{state:!0},wsState:{state:!0},nodeSearch:{state:!0},payload:{state:!0},selectedRequestId:{state:!0},drawerOpen:{state:!0},scanInProgress:{state:!0},rescanMessage:{state:!0},_forceOverride:{state:!0},_clearingOverride:{state:!0}};constructor(){super(),this.dirtySettingsSections=[],this.preferences=Le(),this._navigate=()=>{let[e,t="routing"]=location.hash.split("/"),i=e==="#settings";i&&this.settingsSection==null&&(this.closeDrawer(),this.querySelector("settings-view")?.load()),this.settingsSection=i?t:null,i&&(this._visitedSettings=!0),document.title=`WoLper \xB7 ${i?"Settings":"Dashboard"}`},this._syncPreferences=e=>{(e.key===W||e.key===Ne||e.key===null)&&(this.preferences=Le())},this.wsState="connecting",this.nodeSearch="",this.payload={timestamp:0,nodes:{},requests:[],scan:{},cloudUsage:null},this.selectedRequestId=null,this.drawerOpen=!1,this.scanInProgress=!1,this.rescanMessage="",this._forceOverride=null,this._clearingOverride=!1,this.ws=null,this.retryTimer=null}updated(){this.dispatchEvent(new Event("syntax-highlight",{bubbles:!0,composed:!0}))}createRenderRoot(){return this}connectedCallback(){super.connectedCallback(),this._navigate(),globalThis.addEventListener("hashchange",this._navigate),globalThis.addEventListener("storage",this._syncPreferences),this.connect(),globalThis.addEventListener("scroll",this.updateSection,{passive:!0}),globalThis.addEventListener("hashchange",this.updateSection),this.addEventListener("force-model-set",e=>{this._forceOverride={model:e.detail.model,expiresAt:e.detail.expiresAt}}),this.addEventListener("force-model-cleared",()=>{this._forceOverride=null})}disconnectedCallback(){super.disconnectedCallback(),globalThis.removeEventListener("hashchange",this._navigate),globalThis.removeEventListener("storage",this._syncPreferences),globalThis.removeEventListener("scroll",this.updateSection),globalThis.removeEventListener("hashchange",this.updateSection),this.sectionObserver?.disconnect(),this.retryTimer&&clearTimeout(this.retryTimer),clearTimeout(this.rescanTimer),clearInterval(this.#e),this.ws&&this.ws.close()}firstUpdated(){this.nav=this.querySelector(".section-nav"),this.requestsSection=this.querySelector("#requests"),this.nodesSection=this.querySelector("#nodes"),this.sectionObserver=new ResizeObserver(this.updateSection),this.sectionObserver.observe(this.querySelector("main")),this.sectionObserver.observe(this.requestsSection)}updateSection=()=>{if(!this.nav?.offsetWidth)return;let{innerHeight:e,scrollY:t,location:i}=globalThis,n=e*.3,a=this.requestsSection.getBoundingClientRect().top,o=this.nodesSection.getBoundingClientRect().top,l=t+e>=this.ownerDocument.documentElement.scrollHeight-1,c="#overview";if(t>0&&(l&&a>0&&i.hash==="#requests"?c="#requests":l||o<=n?c="#nodes":a<=n&&(c="#requests")),this.nav.querySelector("[aria-current]")?.hash!==c)for(let d of this.nav.children)d.hash===c?d.setAttribute("aria-current","location"):d.removeAttribute("aria-current")};connect(){let e=globalThis.location.protocol==="https:"?"wss":"ws";this.ws=new globalThis.WebSocket(`${e}://${globalThis.location.host}/ws`),this.ws.onopen=()=>{this.wsState="connected"},this.ws.onclose=()=>{this.isConnected&&(this.wsState="reconnecting",this.retryTimer=setTimeout(()=>this.connect(),3e3))},this.ws.onerror=()=>{this.wsState="disconnected"},this.ws.onmessage=t=>{try{let i=JSON.parse(t.data);i.type==="inventory"&&(this.payload=i.data,this._forceOverride=i.data.forceOverride??null,this.selectedRequestId&&!this.requests.some(n=>n.requestId===this.selectedRequestId)&&this.closeDrawer())}catch{}}}get nodes(){return Object.values(this.payload.nodes||{})}get requests(){return this.payload.requests||[]}get summary(){return St(this.nodes)}get scanStatus(){let e=this.payload.scan||{};return Number.isFinite(e.lastScanAgo)?e.lastScanAgo<0?"Never scanned":e.lastScanAgo<1e3?"Scanned just now":`Scanned ${this._formatTime(e.lastScanAgo)} ago`:"Last scan unavailable"}_formatTime(e){let t=Math.floor(e/1e3);if(t<60)return`${t}s`;let i=Math.floor(t/60);return i<60?`${i}m`:`${Math.floor(i/60)}h`}get selectedRequest(){let e=this.requests.find(t=>t.requestId===this.selectedRequestId);return e?e.hasMessages&&this.#t&&this.#t.requestId===e.requestId?{...e,...this.#t}:e:(this.#t=null,null)}#t=null;#e=null;openRequest(e){this.selectedRequestId=e,this.drawerOpen=!0,this.#i()}closeDrawer(){this.drawerOpen=!1,this.selectedRequestId=null,this.#e&&(clearInterval(this.#e),this.#e=null)}async#i(){this.#e&&(clearInterval(this.#e),this.#e=null);let e=this.selectedRequestId;await this.#s(),!(!this.drawerOpen||this.selectedRequestId!==e||this.#e)&&(this.#e=setInterval(()=>{this.drawerOpen&&this.#s()},2e3))}async#s(){let e=this.selectedRequestId;if(e)try{let t=await fetch(`/admin/requests/${encodeURIComponent(e)}`,{cache:"no-store"});if(!t.ok)return;let i=await t.json();if(i?.requestId!==e||e!==this.selectedRequestId)return;this.#t=i,this.requestUpdate()}catch{}}onRescanClick=async()=>{if(!this.scanInProgress){clearTimeout(this.rescanTimer),this.scanInProgress=!0,this.rescanMessage="";try{let e=await fetch("/admin/discovery/scan-now",{method:"POST",headers:{"Content-Type":"application/json"}});if(!e.ok)throw new Error(`Scan failed: ${e.statusText}`);let t=await e.json();this.rescanMessage=`Scan complete: ${t.nodeCount} nodes found`,this.rescanTimer=setTimeout(()=>{this.rescanMessage=""},3e3)}catch(e){this.rescanMessage=`Scan error: ${e.message}`,this.rescanTimer=setTimeout(()=>{this.rescanMessage=""},5e3)}finally{this.scanInProgress=!1}}};async _clearForceOverride(){if(!this._clearingOverride){this._clearingOverride=!0;try{(await fetch("/admin/force-model",{method:"DELETE"})).ok&&(this._forceOverride=null)}catch{}finally{this._clearingOverride=!1}}}handleRequestSelected(e){this.openRequest(e.detail.requestId)}_renderForceOverrideBanner(){if(!this._forceOverride)return"";let{model:e,expiresAt:t}=this._forceOverride,i=t-Date.now(),n=Math.floor(i/1e3/60),a=i<=0?"expired":n<1?"<1m":`~${n}m`;return r`
      <div class="force-override-banner">
        <span class="force-override-icon">▶</span>
        <span class="force-override-label">
          Next request forced to <strong>${e}</strong>
          <span class="force-override-ttl"> &mdash; expires in ${a}</span>
        </span>
        <button
          class="force-override-cancel"
          ?disabled=${this._clearingOverride}
          @click=${this._clearForceOverride}
          title="Cancel forced model override"
        >Cancel</button>
      </div>
    `}renderScanControls(){let e=this.scanInProgress||this.payload.scan?.inProgress;return r`
      <div class="scan-status">
        <span class="scan-text">${this.scanStatus}</span>
        <button
          class="rescan-btn"
          @click=${this.onRescanClick}
          ?disabled=${e}
          title="Scan the network for Ollama nodes"
        >
          ${v("rescan",17)} ${e?"Scanning\u2026":"Rescan"}
        </button>
        <div role="status" class="rescan-message ${this.rescanMessage.startsWith("Scan error")?"red":"green"}">${this.rescanMessage}</div>
      </div>
    `}render(){let e=this.settingsSection!=null,t=this.preferences.showOfflineNodes?this.nodes:this.nodes.filter(l=>l.reachable),i=this.nodeSearch.trim().toLowerCase(),n=this.payload.timestamp?new Date(this.payload.timestamp).toLocaleTimeString():"",a=this.wsState==="connected",o={connected:"Live",connecting:"Connecting\u2026",reconnecting:"Reconnecting\u2026",disconnected:"Disconnected"};return r`
      <header id="dashboard">
        <div class="topbar" id="overview">
          <div class="logo">
            <img src="/dashboard-assets/wolper.png" alt="" width="44" height="44" />
            WoLper
          </div>
          <dashboard-navigation
            .section=${this.settingsSection}
            .dirtySections=${this.dirtySettingsSections}
            .scanControls=${this.renderScanControls()}
          ></dashboard-navigation>
          <div class="connection">
            ${n?r`
              <span class="updated">
                ${v("clock",15)}
                Updated ${n}
              </span>`:""}
            <span class="ws-status ${a?"live":""}" role="status" title=${o[this.wsState]}>
              <span class="ws-status-label">${o[this.wsState]}</span>
            </span>
          </div>
        </div>
      </header>

      <main ?hidden=${e}>
        <div class="overview">
          <h1>Dashboard</h1>
          ${this.renderScanControls()}
        </div>
        ${this._renderForceOverrideBanner()}
        <dashboard-summary .summary=${this.summary}></dashboard-summary>

        <request-panel id="requests"
          .requests=${this.requests}
          .pageSize=${this.preferences.requestsPerPage}
          .showPreviews=${this.preferences.showRequestPreviews}
          .selectedRequestId=${this.selectedRequestId}
          .drawerOpen=${this.drawerOpen}
          @request-selected=${this.handleRequestSelected}
        ></request-panel>

        <section id="nodes" class="inventory" aria-labelledby="nodes-title">
          <div class="inventory-head">
            <h2 id="nodes-title">Nodes <span class="count">${t.length}${i?" total":""}</span></h2>
            ${t.length||i?r`
              <label class="node-search">
                ${v("search",16)}
                <input type="search" aria-label="Search nodes and models"
                  placeholder="Search nodes or models" .value=${this.nodeSearch}
                  @input=${l=>{this.nodeSearch=l.target.value}} />
              </label>`:""}
          </div>
          <div class="nodes">
            ${re(t,l=>l.host,l=>r`
              <node-card
                .node=${l}
                .query=${i}
                .forcedModel=${this._forceOverride?.model??null}
                .cloudUsage=${l.cloud?this.payload.cloudUsage:null}
              ></node-card>
            `)}
            ${!t.length&&this.nodes.length?r`
              <div class="empty panel">Offline nodes are hidden by your display preferences.</div>
            `:t.length?i?r`
                <div class="empty panel no-results">
                  <strong>No matching nodes or models</strong>
                  <button @click=${()=>{this.nodeSearch=""}}>Clear search</button>
                </div>`:"":r`
              <div class="empty panel">
                <span class="empty-icon">${v("nodes",26)}</span>
                <strong>${this.payload.timestamp?"No nodes found":"Waiting for inventory"}</strong>
                ${this.payload.timestamp?r`
                  <p>Start Ollama on your network and select Rescan.</p>
                  <p>For OpenAI-compatible servers, set <code>OPENAI_NODES</code> and restart WoLper.</p>
                `:""}
              </div>`}
          </div>
        </section>
        ${n?r`
          <footer>Updated ${n}</footer>`:""}
      </main>

      <nav class="section-nav" aria-label="Dashboard sections" ?hidden=${e}>
        <a href="#overview">${v("overview",19)} Overview</a>
        <a href="#requests">${v("activity",19)} Requests</a>
        <a href="#nodes">${v("nodes",19)} Nodes</a>
      </nav>

      ${this._visitedSettings?r`<main class="settings-main" ?hidden=${!e}>
        <settings-view .section=${this.settingsSection??"routing"} .preferences=${this.preferences}
          @settings-draft-change=${l=>{this.dirtySettingsSections=l.detail}}
          @preferences-saved=${l=>{this.preferences=l.detail}}></settings-view>
      </main>`:g}

      <unified-request-drawer
        .open=${this.drawerOpen}
        .request=${this.selectedRequest}
        @drawer-close=${this.closeDrawer}
      ></unified-request-drawer>
    `}};globalThis.customElements.define("router-dashboard",je);export{je as RouterDashboard};
/*! Bundled license information:

@lit/reactive-element/css-tag.js:
  (**
   * @license
   * Copyright 2019 Google LLC
   * SPDX-License-Identifier: BSD-3-Clause
   *)

@lit/reactive-element/reactive-element.js:
lit-html/lit-html.js:
lit-element/lit-element.js:
lit-html/directive.js:
lit-html/directives/repeat.js:
lit-html/async-directive.js:
  (**
   * @license
   * Copyright 2017 Google LLC
   * SPDX-License-Identifier: BSD-3-Clause
   *)

lit-html/is-server.js:
  (**
   * @license
   * Copyright 2022 Google LLC
   * SPDX-License-Identifier: BSD-3-Clause
   *)

lit-html/directive-helpers.js:
lit-html/directives/ref.js:
lit-html/directives/live.js:
  (**
   * @license
   * Copyright 2020 Google LLC
   * SPDX-License-Identifier: BSD-3-Clause
   *)
*/
