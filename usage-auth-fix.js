(function(){
"use strict";

const TOKEN_KEY="ct_map_session_token";
const USER_KEY="ct_map_username";
const EXPIRY_KEY="ct_map_session_expires";
const priorFetch=window.fetch.bind(window);
const protectedPath=/\/((?:session-check|session-revoke|login|report|deep-search|database-events|report-illustration|feedback|crypto-analyze|crypto-workspace|usage-record|usage-stats|usage-history|tab-access-stats))(?:\?|$)/;

function sessionToken(){
  return String(sessionStorage.getItem(TOKEN_KEY)||"");
}

function currentUser(){
  return String(sessionStorage.getItem(USER_KEY)||"").trim().toLowerCase();
}

function refreshAdminUsageButton(){
  const button=document.getElementById("adminUsageButton");
  if(button) button.hidden=currentUser()!=="admin";
}

function enforceSessionExpiry(){
  const raw=String(sessionStorage.getItem(EXPIRY_KEY)||"");
  const expires=Date.parse(raw);
  if(Number.isFinite(expires)&&expires<=Date.now()) lockLocalSession();
}

function lockLocalSession(){
  sessionStorage.removeItem("ct_map_authorized");
  sessionStorage.removeItem(USER_KEY);
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(EXPIRY_KEY);
  document.body.classList.add("locked");
  const screen=document.getElementById("access-screen");
  if(screen) screen.style.display="flex";
  const label=document.getElementById("sessionUserLabel");
  if(label) label.textContent="";
  const error=document.getElementById("access-error");
  if(error) error.textContent="Session expired. Please sign in again.";
}

window.fetch=async function(input,init){
  const url=typeof input==="string"?input:String(input?.url||"");
  const options=init?{...init}:{};
  const token=sessionToken();

  if(token&&protectedPath.test(url)&&!/\/session-revoke(?:\?|$)/.test(url)){
    const headers=new Headers(options.headers||{});
    headers.set("X-Session-Token",token);
    options.headers=headers;
  }

  const response=await priorFetch(input,options);
  if(response.status===401&&protectedPath.test(url)&&!/\/auth-login(?:\?|$)/.test(url)){
    // Other routes answer 401 when the gate itself fails: only /session-check can say the session ended.
    const check=/\/session-check(?:\?|$)/.test(url)?response:await priorFetch(new URL("/session-check",url),{headers:{"X-Session-Token":token},cache:"no-store"}).catch(()=>null);
    if(check&&check.status===401){
      lockLocalSession();
      refreshAdminUsageButton();
    }
  }
  return response;
};

function loadDeepSearch(){
  if(document.getElementById("deepSearchClientScript"))return;
  const script=document.createElement("script");
  script.id="deepSearchClientScript";
  script.src="deep-search.js?v=20261116b";
  script.defer=true;
  document.head.appendChild(script);
}

// Custom Intelligence (deep-search.js, its stylesheet and a /health check) needs a
// session: it waits until the page is unlocked. The login screen and the bare domain
// loaded it for visitors on their way to the hub, and those routes (ctAtlasRoute,
// set first thing in index.html) never load it.
function loadDeepSearchOnceUnlocked(){
  if(window.ctAtlasRoute==="login"||window.ctAtlasRoute==="hub")return;
  const unlocked=()=>!document.body.classList.contains("locked");
  if(unlocked()){loadDeepSearch();return;}
  const observer=new MutationObserver(()=>{
    if(!unlocked())return;
    observer.disconnect();
    loadDeepSearch();
  });
  observer.observe(document.body,{attributes:true,attributeFilter:["class"]});
}


document.addEventListener("DOMContentLoaded",()=>{
  enforceSessionExpiry();
  refreshAdminUsageButton();
  loadDeepSearchOnceUnlocked();
  setInterval(()=>{ enforceSessionExpiry(); refreshAdminUsageButton(); },30000);
});
})();
