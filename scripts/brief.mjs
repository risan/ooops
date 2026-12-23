// Prints a short version of a JSON list from `cf`, without the settings and
// secrets of other apps. It fails when the command before it gave no list.
import { text } from "node:stream/consumers";

const FIELDS = ["id", "type", "name", "domain", "allowed_idps"];

try {
  const list = JSON.parse(await text(process.stdin));

  for (const item of list) {
    const short = Object.fromEntries(FIELDS.filter((key) => key in item).map((key) => [key, item[key]]));

    // An application can cover more addresses than its main one.
    if (item.destinations) {
      short.addresses = item.destinations.map(({ uri, type }) => uri ?? type);
    }

    console.log(JSON.stringify(short));
  }

  console.log(`${list.length} in this list`);
} catch {
  console.error("There is no list to read. See the error of the command.");
  process.exitCode = 1;
}
