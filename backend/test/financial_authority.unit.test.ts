import {test} from "node:test";
import assert from "node:assert/strict";
import {rehearsalRouter} from "../src/financial_authority_router.js";
import {principal} from "./verification-fixtures.js";
import {opaque} from "./relational_migration_fixtures.js";
test("pinned backend executes once; a failure never selects a fallback",async()=>{
 const old=process.env.FIRESTORE_EMULATOR_HOST;process.env.FIRESTORE_EMULATOR_HOST="127.0.0.1:8080";
 try{let calls=0,guards=0;
  const backend=rehearsalRouter({mode:"isolated-rehearsal",projectId:"demo-nospace-wallet",targetIdentity:opaque()},
   {async execute(){calls++;throw new Error("ambiguous");}},async()=>{guards++;});
  await assert.rejects(backend.execute(await principal(),{operation:"paid-unlock",body:{},authorization:"Bearer good-a"}));
  assert.equal(calls,1);assert.equal(guards,1);
 }finally{if(old===undefined)delete process.env.FIRESTORE_EMULATOR_HOST;else process.env.FIRESTORE_EMULATOR_HOST=old;}
});
test("unknown authority, forged principal and failed source guard admit no backend work",async()=>{
 process.env.FIRESTORE_EMULATOR_HOST="127.0.0.1:8080";let calls=0;
 const execute=async()=>{calls++;return {};};
 assert.throws(()=>rehearsalRouter({mode:"production",projectId:"demo-nospace-wallet",targetIdentity:opaque()} as never,{execute},async()=>{}));
 const backend=rehearsalRouter({mode:"isolated-rehearsal",projectId:"demo-nospace-wallet",targetIdentity:opaque()},
 {execute},async()=>{throw new Error("source-not-frozen");});
 await assert.rejects(backend.execute(await principal(),{operation:"wallet",body:{},authorization:"Bearer good-a"}));
 await assert.rejects(backend.execute({uid:"owner-a",provider:"google.com"} as never,{operation:"wallet",body:{},authorization:"Bearer good-a"}));
 assert.equal(calls,0);
});
