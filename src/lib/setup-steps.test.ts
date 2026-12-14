import assert from "node:assert/strict";
import { setupLeft, setupSteps } from "./setup-steps.ts";

const fresh = setupSteps({ realBank: false, practice: 1, payKnown: false, billsLeft: 0, goals: 0 });
assert.deepEqual(fresh.map((s) => s.done), [false, false, false, false, false]); // bills aren't checked before a real bank
assert.equal(fresh[1].label, "Clear the practice bank");
assert.equal(setupLeft(fresh), "0 of 5 done");
const later = setupSteps({ realBank: true, practice: 0, payKnown: true, billsLeft: 3, goals: 1 });
assert.equal(later[3].label, "Check 3 bills Bagman found");
assert.equal(setupLeft(later), "4 of 5 done");
assert.equal(setupLeft(setupSteps({ realBank: true, practice: 0, payKnown: true, billsLeft: 0, goals: 2 })), null);
console.log("setup-steps ok");
