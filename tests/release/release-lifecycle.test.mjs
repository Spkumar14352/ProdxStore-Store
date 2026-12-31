import test from "node:test";
import assert from "node:assert/strict";
import { listingAction, releaseMode, releasePatch, RELEASE_MODES, managedActionUrl, publicHttps, hiddenAppDraft } from "../../frontend/src/lib/release-lifecycle.mjs";
const legacy={is_active:true,show_in_store:true,coming_soon:false,currency:"INR",slug:"book",sales_enabled:true};
test("existing paid checkout is unchanged; disabled sales and inactive/hidden listings cannot purchase from store",()=>{
 assert.deepEqual(listingAction(legacy),{mode:"legacy",label:"Buy now",url:"https://pay.prodxstore.com/checkout/book",commercial:true});
 assert.equal(listingAction({...legacy,sales_enabled:false}).url,null);
 for(const p of [{is_active:false},{show_in_store:false}])assert.equal(listingAction({...legacy,...p}).url,null);
 assert.equal(listingAction({...legacy,external_checkout_url:"https://superprofile.bio/vp/book"}).url,"https://superprofile.bio/vp/book");
});
test("all managed action modes preserve the existing backend coming_soon checkout lock",()=>{
 for(const mode of Object.keys(RELEASE_MODES)){
  const patch=releasePatch(mode,"https://example.com/app");
  assert.equal(patch.coming_soon,true);
  assert.equal(releaseMode({...legacy,...patch}),mode);
  const action=listingAction({...legacy,...patch});
  assert.equal(action.commercial,false);
  assert.equal(action.label,RELEASE_MODES[mode]);
  assert.equal(action.url,mode==="coming_soon"?null:"https://example.com/app");
 }
});
test("unrecognized coming-soon legacy CTA cannot accidentally open a checkout",()=>{
 const action=listingAction({...legacy,coming_soon:true,cta_text:"Buy now",external_checkout_url:"https://pay.prodxstore.com/checkout/book"});
 assert.equal(action.url,null);assert.equal(action.commercial,false);
});
test("malformed, private, test and central checkout destinations are refused for app actions",()=>{
 for(const url of ["javascript:alert(1)","http://example.com","https://user:pass@example.com","https://example.com/?access_token=abc","https://pay.prodxstore.com/checkout/book","https://prodxstore-pay.vercel.app/checkout/book","https://hq.prodxstore.com","https://example.com/#test=secret"]){
  assert.equal(managedActionUrl(url),null);assert.throws(()=>releasePatch("launch_app",url));
 }
 assert.equal(publicHttps("https://play.google.com/store/apps/details?id=com.example"),"https://play.google.com/store/apps/details?id=com.example");
});

test("new app draft satisfies positive price constraint without exposing price or checkout",()=>{
 const p=hiddenAppDraft("prodx-split","ProdX Split",null);
 assert.equal(p.price_paise,1);assert.equal(p.is_active,false);assert.equal(p.show_in_store,false);
 assert.equal(p.sales_enabled,false);assert.equal(p.coming_soon,true);assert.equal(listingAction({...p,is_active:true,show_in_store:true}).url,null);
});
