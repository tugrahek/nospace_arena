import {test} from "node:test";
import assert from "node:assert/strict";
import {Timestamp} from "firebase-admin/firestore";
import {canonical,encodeData,revive,digest} from "../src/relational/migration_contracts.js";
import type {MigrationSnapshot} from "../src/relational/migration_contracts.js";
import {sourceSnapshot} from "../src/relational/migration_source.js";
import {mapMigration} from "../src/relational/migration_mapping.js";
import {fixtureCatalog} from "./paid_unlock_fixtures.js";
test("migration evidence preserves nanoseconds and stable object order without granting provenance",()=>{
 const t=new Timestamp(1700000000,123456789);assert((revive(encodeData(t)) as Timestamp).isEqual(t));
 assert.equal(canonical({b:2,a:1}),canonical({a:1,b:2}));assert.equal(canonical({n:1.2}),'{"n":1.2}');
 assert.notEqual(canonical(encodeData(t)),canonical(encodeData({$timestamp:[t.seconds,t.nanoseconds]})));
 assert.throws(()=>sourceSnapshot({kind:"frozen-migration-source"}));
});
test("empty mapping needs a complete catalog and unknown histories never become zero wallets",()=>{
 const c=fixtureCatalog();
 const base:MigrationSnapshot={format:1,projectId:"demo-nospace-wallet",environment:"test",uid:"owner-a",audited:true,fence:{},digest:digest([]),records:[]};
 assert.throws(()=>mapMigration(base));
 const records=[{path:"paidUnlockCatalogVersions/1",revision:"1",data:c},
 {path:"paidUnlockCatalog/active",revision:"1",data:{schemaVersion:1,version:1,digest:digest([]),packageName:"com.tugrahek.nospace",environment:"test"}}];
 assert.throws(()=>mapMigration({...base,records}));
 assert.throws(()=>mapMigration({...base,records:[{path:"wallets/owner-a/commands/old",revision:"1",data:{state:"reserved"}}]}));
});
