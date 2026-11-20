import { promises as files, openSync as openFile } from "node:fs";
files.writeFile("state", "");
openFile("state", "r+");
