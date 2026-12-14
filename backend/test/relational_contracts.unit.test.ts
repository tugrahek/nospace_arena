import {test} from "node:test";
import assert from "node:assert/strict";
import {integer,exactTime} from "../src/relational/contracts.js";
import {allocate} from "../src/relational/fifo.js";
import {FinancialDatabase} from "../src/relational/connection.js";
test("SQL integer codec accepts exact safe endpoints",()=>{
 assert.equal(integer("9007199254740991"),Number.MAX_SAFE_INTEGER);
 assert.equal(integer("-9007199254740991",true),-Number.MAX_SAFE_INTEGER);
 for(const x of ["9007199254740992","-1","1.0","1e2",1,null,"01"])assert.throws(()=>integer(x));
});
test("FIFO preserves second/nano/ordinal precision and accepts 33 sources",()=>{
 const sources=Array.from({length:33},(_,n)=>({purchaseId:n.toString(16).padStart(64,'0'),seconds:1700000000,nanoseconds:33-n,available:500}));
 const result=allocate(sources,16500);assert.equal(result.length,33);assert.equal(result[0]!.purchaseId,sources[32]!.purchaseId);
 const tie=[{...sources[0]!,nanoseconds:1},{...sources[1]!,nanoseconds:1}];assert.equal(allocate(tie,500)[0]!.purchaseId,sources[0]!.purchaseId);
 assert.throws(()=>allocate(sources,16501));assert.throws(()=>exactTime({seconds:0,nanoseconds:1000000000}));
});
test("production/non-loopback database configuration is rejected before IO",()=>{
 const c={host:"127.0.0.1" as const,port:55435,database:"p1_early",user:"p1_app",identity:"a".repeat(64),projectId:"demo-p1"};
 assert.throws(()=>new FinancialDatabase({...c,database:"production"}));
 assert.throws(()=>new FinancialDatabase({...c,user:"postgres"}));
 assert.throws(()=>new FinancialDatabase({...c,projectId:"real-project"}));
});
