import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  colorHex,
  derivePalette,
  parseHex,
  patchData,
  patchExecutable,
  patchRecords,
  permissionResetCommands,
  supportsVersion,
} from "../bin/wetype-accent.mjs";

function serializedRGBA(rgba) {
  const result = Buffer.alloc(32);
  rgba.forEach((component, index) => result.writeDoubleLE(component / 255, index * 8));
  return result;
}

test("解析十六进制颜色", () => {
  assert.deepEqual(parseHex("#0A84FF"), { red: 10, green: 132, blue: 255 });
  assert.equal(colorHex(parseHex("0a84ff")), "#0A84FF");
  assert.throws(() => parseHex("blue"), /无效颜色/);
});

test("自动生成辅助颜色", () => {
  const palette = derivePalette({ color: "#007AFF" });
  assert.equal(colorHex(palette.light), "#007AFF");
  assert.equal(colorHex(palette.dark), "#1485FF");
  assert.equal(colorHex(palette.secondary), "#409BFF");
  assert.equal(colorHex(palette.background), "#E6F2FF");
});

test("比较微信输入法版本", () => {
  for (const version of ["2.2", "2.2.0", "2.2.1", "2.10.0", "3.0.0"]) {
    assert.equal(supportsVersion(version), true);
  }
  for (const version of ["2.1.99", "1.99.99", "2.2.0-beta", "invalid"]) {
    assert.equal(supportsVersion(version), false);
  }
});

test("只替换预期数量的序列化颜色", () => {
  const palette = derivePalette({ color: "#007AFF" });
  const chunks = [Buffer.from("fixture")];
  for (const record of patchRecords(palette)) {
    for (let index = 0; index < record.expectedOccurrences; index += 1) {
      chunks.push(serializedRGBA(record.source), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    }
  }
  const fixture = Buffer.concat(chunks);
  const patched = patchData(fixture, palette);
  assert.equal(patched.length, fixture.length);
  assert.notDeepEqual(patched, fixture);
  assert.throws(() => patchData(Buffer.alloc(0), palette), /数量异常/);
});

test("以登录用户身份重置辅助功能和麦克风授权", () => {
  const elevated = permissionResetCommands(501, true);
  assert.deepEqual(
    elevated.map(({ service }) => service),
    ["Accessibility", "Microphone"],
  );
  assert.deepEqual(elevated[1], {
    service: "Microphone",
    executable: "/bin/launchctl",
    args: [
      "asuser",
      "501",
      "/usr/bin/sudo",
      "-u",
      "#501",
      "/usr/bin/tccutil",
      "reset",
      "Microphone",
      "com.tencent.inputmethod.wetype",
    ],
  });
  assert.deepEqual(permissionResetCommands(501, false)[0], {
    service: "Accessibility",
    executable: "/usr/bin/tccutil",
    args: ["reset", "Accessibility", "com.tencent.inputmethod.wetype"],
  });
});

// 生成只含 __TEXT,__text 的最小 64 位 Mach-O，代码放在头部之后。
function machO(cpuType, code) {
  const headerSize = 32 + 72 + 80;
  const body = Buffer.alloc(headerSize + code.length + 32);
  body.writeUInt32LE(0xfeedfacf, 0);
  body.writeUInt32LE(cpuType, 4);
  body.writeUInt32LE(1, 16);
  body.writeUInt32LE(72 + 80, 20);
  const segment = 32;
  body.writeUInt32LE(0x19, segment);
  body.writeUInt32LE(72 + 80, segment + 4);
  body.write("__TEXT", segment + 8, "latin1");
  body.writeBigUInt64LE(0x100000000n, segment + 24);
  body.writeBigUInt64LE(BigInt(body.length), segment + 32);
  body.writeBigUInt64LE(0n, segment + 40);
  body.writeBigUInt64LE(BigInt(body.length), segment + 48);
  body.writeUInt32LE(1, segment + 64);
  const section = segment + 72;
  body.write("__text", section, "latin1");
  body.write("__TEXT", section + 16, "latin1");
  body.writeBigUInt64LE(BigInt(0x100000000 + headerSize), section + 32);
  body.writeBigUInt64LE(BigInt(code.length), section + 40);
  code.copy(body, headerSize);
  return body;
}

function arm64Code(value, { copies = 1 } = {}) {
  const word = Buffer.from(`${value}\0`, "ascii").readBigUInt64LE(0);
  const chunks = [0, 1, 2, 3].map((index) => Number((word >> BigInt(index * 16)) & 0xffffn));
  const code = Buffer.alloc(copies * 32);
  for (let copy = 0; copy < copies; copy += 1) {
    const base = copy * 32;
    code.writeUInt32LE((0xd2800000 | (chunks[0] << 5)) >>> 0, base);
    for (let shift = 1; shift < 4; shift += 1) {
      code.writeUInt32LE((0xf2800000 | (shift << 21) | (chunks[shift] << 5)) >>> 0, base + shift * 4);
    }
  }
  return code;
}

function x86Code(value) {
  return Buffer.concat([Buffer.from([0x48, 0xbf]), Buffer.from(`${value}\0`, "ascii"), Buffer.alloc(6)]);
}

function universal(slices) {
  const header = Buffer.alloc(4096);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  let offset = header.length;
  slices.forEach(({ cpuType, data }, index) => {
    const entry = 8 + index * 20;
    header.writeUInt32BE(cpuType, entry);
    header.writeUInt32BE(offset, entry + 8);
    header.writeUInt32BE(data.length, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...slices.map(({ data }) => data)]);
}

const ARM64 = 0x0100000c;
const X86_64 = 0x01000007;

test("替换可执行文件中内置的菜单颜色", () => {
  const palette = derivePalette({ color: "#007AFF" });
  const binary = universal([
    { cpuType: X86_64, data: machO(X86_64, Buffer.concat([x86Code("#00B176"), x86Code("#23C891")])) },
    { cpuType: ARM64, data: machO(ARM64, Buffer.concat([arm64Code("#00B176"), arm64Code("#23C891")])) },
  ]);
  const result = patchExecutable(binary, palette);
  assert.deepEqual(result.applied, ["更多菜单选中背景", "语音输入音量条"]);
  assert.deepEqual(result.skipped, ["语音输入悬浮胶囊"]);
  assert.equal(result.data.length, binary.length);
  assert.ok(result.data.includes(Buffer.from("#007AFF\0")));
  assert.ok(!result.data.includes(Buffer.from("#00B176\0")));

  const again = patchExecutable(result.data, palette);
  assert.deepEqual(again.applied, []);
  assert.deepEqual(again.data, result.data);
});

test("版本不匹配时跳过内置颜色而不报错", () => {
  const palette = derivePalette({ color: "#007AFF" });
  const missingInOneSlice = universal([
    { cpuType: X86_64, data: machO(X86_64, x86Code("#00B176")) },
    { cpuType: ARM64, data: machO(ARM64, Buffer.alloc(64)) },
  ]);
  const duplicated = universal([{ cpuType: ARM64, data: machO(ARM64, arm64Code("#00B176", { copies: 2 })) }]);
  const noLoadCommands = universal([{ cpuType: ARM64, data: arm64Code("#00B176") }]);
  for (const binary of [missingInOneSlice, duplicated, noLoadCommands, Buffer.alloc(0), Buffer.from("not mach-o")]) {
    const result = patchExecutable(binary, palette);
    assert.deepEqual(result.applied, []);
    assert.deepEqual(result.data, binary);
  }
});

test(
  "可选真实 WeType 可执行文件同步全部内置颜色",
  { skip: !process.env.WETYPE_EXECUTABLE_FIXTURE },
  () => {
    const original = fs.readFileSync(process.env.WETYPE_EXECUTABLE_FIXTURE);
    const palette = derivePalette({ color: "#007AFF" });
    const result = patchExecutable(original, palette);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.applied, ["更多菜单选中背景", "语音输入音量条", "语音输入悬浮胶囊"]);
    assert.equal(result.data.length, original.length);
    assert.deepEqual(patchExecutable(result.data, palette).applied, []);
  },
);

test("可选真实 Assets.car 通过 Apple 校验", { skip: !process.env.WETYPE_ORIGINAL_ASSETS_FIXTURE }, () => {
  const source = fs.readFileSync(process.env.WETYPE_ORIGINAL_ASSETS_FIXTURE);
  const palette = derivePalette({
    color: "#007AFF",
    dark: "#0A84FF",
    secondary: "#409CFF",
    background: "#E8F2FF",
  });
  const destination = path.join(os.tmpdir(), `wetype-accent-real-${randomUUID()}.car`);
  try {
    fs.writeFileSync(destination, patchData(source, palette));
    const result = spawnSync("/usr/bin/assetutil", ["--validate-file", destination]);
    assert.equal(result.status, 0);
  } finally {
    fs.rmSync(destination, { force: true });
  }
});
