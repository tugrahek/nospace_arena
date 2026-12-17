import {test} from "node:test";
import assert from "node:assert/strict";
import {createBackendApi} from "../src/api.js";
import {resultV1,entitlementsV1} from "../src/relational/api_projection.js";
import {auth} from "./verification-fixtures.js";
import {apiRequest,opaque} from "./relational_migration_fixtures.js";
test("exact V1 projection accepts valid history but never truncates V2 or event counters",()=>{
 const r={historicalOutcome:{spendId:opaque(),request:{requestId:opaque(),itemKind:"character",itemId:"drag",catalogVersion:1},
 outcome:"insufficient-balance",debit:0,price:300,evaluatedCatalogVersion:1,balanceAfter:0,walletVersion:0,entitlementVersion:0,createdAt:"2026-01-01T00:00:00.000Z"},
 currentWallet:{paidBalance:0,version:0,status:"active",updatedAt:null},currentEntitlement:null,currentEntitlementVersion:0};
 assert.equal(resultV1(r),r);assert.throws(()=>resultV1({...r,format:"nospace:paid-projection:v2",currentEligibilityVersion:2}));
 assert.throws(()=>entitlementsV1({currentWallet:r.currentWallet,currentEntitlementVersion:2,items:[]}));
});
test("shared dispatcher rejects body-selected authority and bad auth before effects",async()=>{
 let effects=0,limits=0;
 const api=createBackendApi(auth,{async execute(){effects++;return {};}},async()=>{limits++;});
 const r=apiRequest("/v1/paid-unlocks",{requestId:opaque(),itemKind:"character",itemId:"drag",catalogVersion:1,backend:"relational"});
 assert.equal((await api(r)).status,400);
 assert.equal((await api(apiRequest("/v1/paid-wallet",undefined,"bad"))).status,401);
 assert.equal(effects,0);assert.equal(limits,0);
});
