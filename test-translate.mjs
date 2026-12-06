import { _test } from "./src/index.js";

const { hasLetters, isMostlyChinese, translateMaybe } = _test;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(hasLetters("hello"), "letters en");
assert(hasLetters("你好"), "letters zh");
assert(!hasLetters("123 !!!"), "no letters");
assert(isMostlyChinese("你好世界"), "mostly zh");
assert(!isMostlyChinese("hello world"), "mostly en");
assert(isMostlyChinese("这是一个 test"), "mixed mostly zh");

const skipCmd = await translateMaybe("/start");
assert(skipCmd == null, "skip command");
const skipNum = await translateMaybe("12345 !!!");
assert(skipNum == null, "skip no letters");

const enOut = await translateMaybe("Good morning, how are you today?");
console.log("EN->ZH:", enOut);
assert(enOut && isMostlyChinese(enOut), "en translates to chinese");

const zhOut = await translateMaybe("早上好，今天天气怎么样？");
console.log("ZH->EN:", zhOut);
assert(zhOut && !isMostlyChinese(zhOut), "zh translates to english");

console.log("ALL TESTS PASSED");
