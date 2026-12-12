#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const VERSION = "0.2.2";
const MINIMUM_WETYPE_VERSION = "2.2.0";
const DEFAULT_APP_PATH = "/Library/Input Methods/WeType.app";
const SUPPORT_PATH = "/Library/Application Support/WeTypeAccent";
const STATE_PATH = path.join(SUPPORT_PATH, "state.json");
const KNOWN_220_ASSETS_SHA256 =
  "b4d474f0b9133fc314d1a12bee4cff2ce2e4a9563dcc6b2f4856b7ca26816a3b";
const BUNDLE_IDENTIFIER = "com.tencent.inputmethod.wetype";
// 签名身份变化后，绑定在旧签名上的授权会失效，且在系统设置里重新打开开关也无法恢复。
const PERMISSION_SERVICES = ["Accessibility", "Microphone"];

class AccentError extends Error {}

export function parseHex(value) {
  const normalized = value.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new AccentError(`无效颜色“${value}”，请使用 #RRGGBB 格式。`);
  }
  return {
    red: Number.parseInt(normalized.slice(0, 2), 16),
    green: Number.parseInt(normalized.slice(2, 4), 16),
    blue: Number.parseInt(normalized.slice(4, 6), 16),
  };
}

export function colorHex(color) {
  return `#${[color.red, color.green, color.blue]
    .map((component) => component.toString(16).padStart(2, "0"))
    .join("")}`.toUpperCase();
}

function mixWithWhite(color, amount) {
  const mix = (channel) => Math.round(channel * (1 - amount) + 255 * amount);
  return { red: mix(color.red), green: mix(color.green), blue: mix(color.blue) };
}

export function derivePalette({ color, dark, secondary, background }) {
  const lightColor = parseHex(color);
  return {
    light: lightColor,
    dark: dark ? parseHex(dark) : mixWithWhite(lightColor, 0.08),
    secondary: secondary ? parseHex(secondary) : mixWithWhite(lightColor, 0.25),
    background: background ? parseHex(background) : mixWithWhite(lightColor, 0.9),
  };
}

function versionComponents(version) {
  const parts = version.split(".");
  if (parts.length === 0 || parts.some((part) => !/^\d+$/.test(part))) return null;
  const values = parts.map(Number);
  return values.every(Number.isSafeInteger) ? values : null;
}

export function supportsVersion(version) {
  const candidate = versionComponents(version);
  const minimum = versionComponents(MINIMUM_WETYPE_VERSION);
  if (!candidate || !minimum) return false;
  const count = Math.max(candidate.length, minimum.length);
  for (let index = 0; index < count; index += 1) {
    const lhs = candidate[index] ?? 0;
    const rhs = minimum[index] ?? 0;
    if (lhs !== rhs) return lhs > rhs;
  }
  return true;
}

function serializedRGBA(rgba) {
  const result = Buffer.alloc(32);
  rgba.forEach((component, index) => result.writeDoubleLE(component / 255, index * 8));
  return result;
}

export function patchRecords(palette) {
  const rgba = (color) => [color.red, color.green, color.blue, 255];
  return [
    {
      name: "bc16 light/universal",
      source: [22, 172, 102, 255],
      target: rgba(palette.light),
      expectedOccurrences: 2,
    },
    {
      name: "bc16 dark",
      source: [0, 212, 142, 255],
      target: rgba(palette.dark),
      expectedOccurrences: 1,
    },
    {
      name: "bg02 light/universal",
      source: [232, 247, 240, 255],
      target: rgba(palette.background),
      expectedOccurrences: 2,
    },
    {
      name: "bg03 light/universal",
      source: [0, 177, 118, 255],
      target: rgba(palette.light),
      expectedOccurrences: 2,
    },
    {
      name: "bg03 dark",
      source: [0, 168, 111, 255],
      target: rgba(palette.dark),
      expectedOccurrences: 1,
    },
    {
      name: "bg04 all appearances",
      source: [35, 200, 145, 255],
      target: rgba(palette.secondary),
      expectedOccurrences: 3,
    },
  ];
}

export function patchData(data, palette) {
  const output = Buffer.from(data);
  for (const record of patchRecords(palette)) {
    const source = serializedRGBA(record.source);
    const target = serializedRGBA(record.target);
    const offsets = [];
    let offset = output.indexOf(source);
    while (offset !== -1) {
      offsets.push(offset);
      offset = output.indexOf(source, offset + source.length);
    }
    if (offsets.length !== record.expectedOccurrences) {
      throw new AccentError(
        `颜色记录 ${record.name} 数量异常：预期 ${record.expectedOccurrences}，实际 ${offsets.length}。`,
      );
    }
    for (const targetOffset of offsets) target.copy(output, targetOffset);
  }
  return output;
}

const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function machOSlices(data) {
  if (data.length < 8) return [];
  const fatMagic = data.readUInt32BE(0);
  if (fatMagic === 0xcafebabe || fatMagic === 0xcafebabf) {
    const is64 = fatMagic === 0xcafebabf;
    const count = data.readUInt32BE(4);
    const entrySize = is64 ? 32 : 20;
    const slices = [];
    for (let index = 0; index < count; index += 1) {
      const entry = 8 + index * entrySize;
      if (entry + entrySize > data.length) return [];
      const cpuType = data.readUInt32BE(entry);
      const offset = is64 ? Number(data.readBigUInt64BE(entry + 8)) : data.readUInt32BE(entry + 8);
      const size = is64 ? Number(data.readBigUInt64BE(entry + 16)) : data.readUInt32BE(entry + 12);
      if (offset + size > data.length) return [];
      slices.push({ cpuType, offset, size });
    }
    return slices;
  }
  if (data.readUInt32LE(0) === 0xfeedfacf) {
    return [{ cpuType: data.readUInt32LE(4), offset: 0, size: data.length }];
  }
  return [];
}

function cString(buffer, offset, length) {
  const raw = buffer.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("latin1");
}

// 读取 64 位 Mach-O 的段和节，并提供虚拟地址与文件偏移的换算。
function machOLayout(data, slice) {
  if (slice.size < 32 || data.readUInt32LE(slice.offset) !== 0xfeedfacf) return null;
  const commandCount = data.readUInt32LE(slice.offset + 16);
  const segments = [];
  let cursor = slice.offset + 32;
  for (let index = 0; index < commandCount; index += 1) {
    if (cursor + 8 > slice.offset + slice.size) return null;
    const command = data.readUInt32LE(cursor);
    const commandSize = data.readUInt32LE(cursor + 4);
    if (commandSize < 8) return null;
    if (command === 0x19) {
      const segment = {
        name: cString(data, cursor + 8, 16),
        vmaddr: Number(data.readBigUInt64LE(cursor + 24)),
        fileoff: Number(data.readBigUInt64LE(cursor + 40)),
        filesize: Number(data.readBigUInt64LE(cursor + 48)),
        sections: [],
      };
      const sectionCount = data.readUInt32LE(cursor + 64);
      for (let section = 0; section < sectionCount; section += 1) {
        const at = cursor + 72 + section * 80;
        segment.sections.push({
          name: cString(data, at, 16),
          addr: Number(data.readBigUInt64LE(at + 32)),
          size: Number(data.readBigUInt64LE(at + 40)),
        });
      }
      segments.push(segment);
    }
    cursor += commandSize;
  }
  const text = segments.find((segment) => segment.name === "__TEXT");
  const code = text?.sections.find((section) => section.name === "__text");
  if (!text || !code) return null;
  const toFile = (address, length = 1) => {
    for (const segment of segments) {
      if (address >= segment.vmaddr && address + length <= segment.vmaddr + segment.filesize) {
        const offset = slice.offset + segment.fileoff + (address - segment.vmaddr);
        return offset + length <= slice.offset + slice.size ? offset : -1;
      }
    }
    return -1;
  };
  const toAddress = (offset) => text.vmaddr + (offset - slice.offset - text.fileoff);
  return { text, code, toFile, toAddress };
}

// __TEXT 段最后一个节之后、段结尾之前的全零填充，用来存放新增的颜色常量。
function textPadding(data, layout, length) {
  const sectionsEnd = Math.max(...layout.text.sections.map((section) => section.addr + section.size));
  const start = Math.ceil(sectionsEnd / 4) * 4;
  const end = layout.text.vmaddr + layout.text.filesize;
  if (end - start < length) return null;
  const offset = layout.toFile(start, length);
  if (offset === -1 || data.subarray(offset, offset + length).some((byte) => byte !== 0)) return null;
  return { address: start, offset };
}

function component(value) {
  return value / 255;
}

function sameColor(values, rgb) {
  return values.length === 3 && values.every((value, index) => value === component(rgb[index]));
}

function floatBytes(colors) {
  const buffer = Buffer.alloc(colors.length * 12);
  colors.forEach((color, index) => {
    buffer.writeFloatLE(component(color.red), index * 12);
    buffer.writeFloatLE(component(color.green), index * 12 + 4);
    buffer.writeFloatLE(component(color.blue), index * 12 + 8);
  });
  return buffer;
}

function word(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
}

function int32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32LE(value);
  return buffer;
}

// ---- 代码里的 NSColor(hexString: "#RRGGBB") ----
// 7 个字符的 Swift 小字符串会直接编码进指令的立即数，等长替换即可改色。

function smallStringChunks(value) {
  const bits = Buffer.from(`${value}\0`, "ascii").readBigUInt64LE(0);
  return [0, 1, 2, 3].map((index) => Number((bits >> BigInt(index * 16)) & 0xffffn));
}

// mov xD, #c0; movk xD, #c1, lsl #16; movk xD, #c2, lsl #32; movk xD, #c3, lsl #48
function locateHexArm64(data, slice, layout, source, target) {
  const chunks = smallStringChunks(source);
  const first = (0xd2800000 | (chunks[0] << 5)) >>> 0;
  const start = layout.toFile(layout.code.addr, layout.code.size);
  if (start === -1) return null;
  const matches = [];
  for (let offset = start; offset <= start + layout.code.size - 16; offset += 4) {
    const instruction = data.readUInt32LE(offset);
    if ((instruction & 0xffffffe0) >>> 0 !== first) continue;
    const register = instruction & 31;
    let same = true;
    for (let shift = 1; shift < 4 && same; shift += 1) {
      same =
        data.readUInt32LE(offset + shift * 4) ===
        (0xf2800000 | (shift << 21) | (chunks[shift] << 5) | register) >>> 0;
    }
    if (same) matches.push(offset);
  }
  if (matches.length !== 1) return null;
  const replacement = smallStringChunks(target);
  return [0, 1, 2, 3].map((shift) => {
    const at = matches[0] + shift * 4;
    const instruction = data.readUInt32LE(at);
    return { offset: at, bytes: word((instruction & ~(0xffff << 5)) | (replacement[shift] << 5)) };
  });
}

// movabs r64, imm64（REX.W + B8..BF）
function locateHexX86(data, slice, layout, source, target) {
  const pattern = Buffer.from(`${source}\0`, "ascii");
  const start = layout.toFile(layout.code.addr, layout.code.size);
  if (start === -1) return null;
  const end = start + layout.code.size;
  const matches = [];
  let offset = data.indexOf(pattern, start + 2);
  while (offset !== -1 && offset + pattern.length <= end) {
    const rex = data[offset - 2];
    const opcode = data[offset - 1];
    if ((rex === 0x48 || rex === 0x49) && opcode >= 0xb8 && opcode <= 0xbf) matches.push(offset);
    offset = data.indexOf(pattern, offset + 1);
  }
  if (matches.length !== 1) return null;
  return [{ offset: matches[0], bytes: Buffer.from(target, "ascii") }];
}

// ---- 语音输入悬浮胶囊的渐变 ----
// VoiceRippleView.gradientTopColor / gradientBottomColor 由两个小函数从共享常量池读取
// 通道值，再跳转到同一个调用 colorWithSRGBRed:green:blue:alpha: 的函数。常量池被很多
// 界面共用不能改，所以改为由两个小函数提供单精度通道值（arm64 存进 __TEXT 段末尾的
// 填充区，x86_64 直接写进指令），并把共享函数里的双精度搬运改成单精度转双精度。
const GRADIENT_TOP = [0, 212, 142];
const GRADIENT_BOTTOM = [35, 200, 145];

const ARM64_NOP = 0xd503201f;
const ARM64_MOVI_D0_ZERO = 0x2f00e400;
// stp d11, d10, [sp, #-0x40]!; stp d9, d8; stp x20, x19; stp x29, x30; add x29, sp, #0x30;
// mov x19, x1; fmov d8, d2; fmov d9, d1; fmov d10, d0
const ARM64_GRADIENT_BODY = [
  0x6dbc2beb, 0x6d0123e9, 0xa9024ff4, 0xa9037bfd, 0x9100c3fd, 0xaa0103f3, 0x1e604048, 0x1e604029,
  0x1e60400a,
];

function signExtend(value, bits) {
  return value & (1 << (bits - 1)) ? value - 2 ** bits : value;
}

function arm64Page(address) {
  return address - (address % 4096);
}

function isArm64Adrp(instruction, register) {
  return (instruction & 0x9f00001f) >>> 0 === (0x90000000 | register) >>> 0;
}

function arm64AdrpTarget(instruction, pc) {
  const immediate = (((instruction >>> 5) & 0x7ffff) << 2) | ((instruction >>> 29) & 3);
  return arm64Page(pc) + signExtend(immediate, 21) * 4096;
}

function encodeArm64Adrp(pc, target, register) {
  let delta = (arm64Page(target) - arm64Page(pc)) / 4096;
  if (delta < -(2 ** 20) || delta >= 2 ** 20) return null;
  if (delta < 0) delta += 2 ** 21;
  return (0x90000000 | ((delta & 3) << 29) | ((delta >>> 2) << 5) | register) >>> 0;
}

function arm64BranchTarget(instruction, pc) {
  return pc + signExtend(instruction & 0x3ffffff, 26) * 4;
}

function isArm64Branch(instruction) {
  return (instruction & 0xfc000000) >>> 0 === 0x14000000;
}

// adrp x8, page; ldr dT, [x8, #off]
function arm64LoadedDouble(data, layout, offset, register) {
  const adrp = data.readUInt32LE(offset);
  const load = data.readUInt32LE(offset + 4);
  if (!isArm64Adrp(adrp, 8)) return null;
  if ((load & 0xffc003ff) >>> 0 !== (0xfd400000 | (8 << 5) | register) >>> 0) return null;
  const address = arm64AdrpTarget(adrp, layout.toAddress(offset)) + ((load >>> 10) & 0xfff) * 8;
  const at = layout.toFile(address, 8);
  return at === -1 ? null : data.readDoubleLE(at);
}

function isArm64StubPrologue(data, offset) {
  return (
    isArm64Adrp(data.readUInt32LE(offset), 1) &&
    (data.readUInt32LE(offset + 4) & 0xffc003ff) >>> 0 === 0x91000021
  );
}

function locateGradientArm64(data, slice, layout, palette) {
  const start = layout.toFile(layout.code.addr, layout.code.size);
  if (start === -1) return null;
  const end = start + layout.code.size;
  const candidates = [];
  for (let offset = start + 24; offset + 4 * 11 <= end; offset += 4) {
    if (data.readUInt32LE(offset) !== ARM64_MOVI_D0_ZERO) continue;
    const top = offset - 24;
    const bottom = top + 32;
    if (!isArm64StubPrologue(data, top) || !isArm64StubPrologue(data, bottom)) continue;
    const topValues = [0, arm64LoadedDouble(data, layout, top + 8, 1), arm64LoadedDouble(data, layout, top + 16, 2)];
    const bottomValues = [0, 1, 2].map((register) =>
      arm64LoadedDouble(data, layout, bottom + 8 + register * 8, register),
    );
    if (!sameColor(topValues, GRADIENT_TOP) || !sameColor(bottomValues, GRADIENT_BOTTOM)) continue;
    const topBranch = data.readUInt32LE(top + 28);
    const bottomBranch = data.readUInt32LE(bottom + 32);
    if (!isArm64Branch(topBranch) || !isArm64Branch(bottomBranch)) continue;
    const body = arm64BranchTarget(topBranch, layout.toAddress(top + 28));
    if (arm64BranchTarget(bottomBranch, layout.toAddress(bottom + 32)) !== body) continue;
    candidates.push({ top, bottom, body });
  }
  if (candidates.length !== 1) return null;
  const { top, bottom, body } = candidates[0];
  const bodyOffset = layout.toFile(body, ARM64_GRADIENT_BODY.length * 4);
  if (bodyOffset === -1) return null;
  if (!ARM64_GRADIENT_BODY.every((value, index) => data.readUInt32LE(bodyOffset + index * 4) === value)) {
    return null;
  }

  // 共享函数只能被这两个小函数使用，否则改动会波及其它颜色。
  const callers = [];
  for (let offset = start; offset < end; offset += 4) {
    const instruction = data.readUInt32LE(offset);
    if ((instruction & 0x7c000000) >>> 0 !== 0x14000000) continue;
    if (arm64BranchTarget(instruction, layout.toAddress(offset)) === body) callers.push(offset);
  }
  if (callers.length !== 2 || !callers.includes(top + 28) || !callers.includes(bottom + 32)) return null;

  const padding = textPadding(data, layout, 24);
  if (!padding || arm64Page(padding.address) !== arm64Page(padding.address + 20)) return null;
  const pageOffset = padding.address % 4096;
  const loadSingle = (target, offset) => (0xbd400000 | ((offset / 4) << 10) | (8 << 5) | target) >>> 0;
  const topAdrp = encodeArm64Adrp(layout.toAddress(top + 8), padding.address, 8);
  const bottomAdrp = encodeArm64Adrp(layout.toAddress(bottom + 8), padding.address, 8);
  if (topAdrp === null || bottomAdrp === null) return null;
  const words = (offset, values) => ({ offset, bytes: Buffer.concat(values.map(word)) });
  return [
    { offset: padding.offset, bytes: floatBytes([palette.light, palette.secondary]) },
    words(top + 8, [
      topAdrp,
      loadSingle(0, pageOffset),
      loadSingle(1, pageOffset + 4),
      loadSingle(2, pageOffset + 8),
      ARM64_NOP,
    ]),
    words(bottom + 8, [
      bottomAdrp,
      loadSingle(0, pageOffset + 12),
      loadSingle(1, pageOffset + 16),
      loadSingle(2, pageOffset + 20),
      ARM64_NOP,
      ARM64_NOP,
    ]),
    // fmov dN, dM → fcvt dN, sM
    words(bodyOffset + 24, [0x1e22c048, 0x1e22c029, 0x1e22c00a]),
  ];
}

const X86_TOP_TAIL = Buffer.from([0x0f, 0x57, 0xc0, 0x5d, 0xe9]); // xorps xmm0; pop rbp; jmp
const X86_STUB_HEAD = Buffer.from([0x55, 0x48, 0x89, 0xe5, 0x48, 0x8d, 0x35]); // push; mov; lea rsi
const X86_BODY_HEAD = Buffer.from(
  "554889e5534883ec184889f3f20f1155e0f20f114de8f20f1145f0",
  "hex",
);
const X86_BODY_LOADS = Buffer.from("f20f1045f0f20f104de8f20f1055e0", "hex");
const X86_PADDING_BYTES = new Set([0x00, 0x0f, 0x1f, 0x2e, 0x40, 0x44, 0x66, 0x80, 0x84, 0x90, 0xcc]);

// movsd xmmN, [rip + disp32]
function x86LoadedDouble(data, layout, offset, register) {
  const opcode = Buffer.from([0xf2, 0x0f, 0x10, 0x05 | (register << 3)]);
  if (!data.subarray(offset, offset + 4).equals(opcode)) return null;
  const address = layout.toAddress(offset) + 8 + data.readInt32LE(offset + 4);
  const at = layout.toFile(address, 8);
  return at === -1 ? null : data.readDoubleLE(at);
}

function locateGradientX86(data, slice, layout, palette) {
  const start = layout.toFile(layout.code.addr, layout.code.size);
  if (start === -1) return null;
  const end = start + layout.code.size;
  const candidates = [];
  let tail = data.indexOf(X86_TOP_TAIL, start + 27);
  while (tail !== -1 && tail + 9 <= end) {
    const top = tail - 27;
    const topAddress = layout.toAddress(top);
    const bottom = top + (Math.ceil((topAddress + 36) / 16) * 16 - topAddress);
    if (
      data.subarray(top, top + 7).equals(X86_STUB_HEAD) &&
      data.subarray(bottom, bottom + 7).equals(X86_STUB_HEAD) &&
      data.subarray(top + 36, bottom).every((byte) => X86_PADDING_BYTES.has(byte)) &&
      data[bottom + 35] === 0x5d &&
      data[bottom + 36] === 0xe9
    ) {
      const topValues = [0, x86LoadedDouble(data, layout, top + 11, 1), x86LoadedDouble(data, layout, top + 19, 2)];
      const bottomValues = [0, 1, 2].map((register) =>
        x86LoadedDouble(data, layout, bottom + 11 + register * 8, register),
      );
      const body = topAddress + 36 + data.readInt32LE(top + 32);
      const bottomBody = layout.toAddress(bottom) + 41 + data.readInt32LE(bottom + 37);
      if (sameColor(topValues, GRADIENT_TOP) && sameColor(bottomValues, GRADIENT_BOTTOM) && body === bottomBody) {
        candidates.push({ top, bottom, body });
      }
    }
    tail = data.indexOf(X86_TOP_TAIL, tail + 1);
  }
  if (candidates.length !== 1) return null;
  const { top, bottom, body } = candidates[0];
  const bodyOffset = layout.toFile(body, 0x60);
  if (bodyOffset === -1 || !data.subarray(bodyOffset, bodyOffset + X86_BODY_HEAD.length).equals(X86_BODY_HEAD)) {
    return null;
  }
  const region = data.subarray(bodyOffset, bodyOffset + 0x60);
  const loads = region.indexOf(X86_BODY_LOADS);
  if (loads === -1 || region.indexOf(X86_BODY_LOADS, loads + 1) !== -1) return null;

  const callers = [];
  for (let offset = start; offset + 5 <= end; offset += 1) {
    const opcode = data[offset];
    if (opcode !== 0xe8 && opcode !== 0xe9) continue;
    if (layout.toAddress(offset) + 5 + data.readInt32LE(offset + 1) === body) callers.push(offset);
  }
  if (callers.length !== 2 || !callers.includes(top + 31) || !callers.includes(bottom + 36)) return null;

  const topAddress = layout.toAddress(top);
  const bottomAddress = layout.toAddress(bottom);
  // 两个小函数后面都是对齐填充，重排后 44 字节，不越过下一个函数。
  const fits = (stub, available) =>
    available >= 44 && data.subarray(stub + 36, stub + 44).every((byte) => X86_PADDING_BYTES.has(byte));
  if (!fits(top, bottom - top) || !data.subarray(bottom + 41, bottom + 44).every((byte) => X86_PADDING_BYTES.has(byte))) {
    return null;
  }
  // mov eax, imm32; movd xmmN, eax：把单精度通道值直接写进指令，不依赖额外空间。
  const loadSingle = (register, value) => {
    const bits = Buffer.alloc(4);
    bits.writeFloatLE(component(value));
    return Buffer.concat([Buffer.from([0xb8]), bits, Buffer.from([0x66, 0x0f, 0x6e, 0xc0 | (register << 3)])]);
  };
  const stub = (offset, address, color) =>
    Buffer.concat([
      data.subarray(offset, offset + 11), // push rbp; mov rbp, rsp; lea rsi, [rip + disp]（位置不变）
      loadSingle(0, color.red),
      loadSingle(1, color.green),
      loadSingle(2, color.blue),
      Buffer.from([0x5d, 0xe9]),
      int32(body - (address + 44)),
    ]);
  return [
    { offset: top, bytes: stub(top, topAddress, palette.light) },
    { offset: bottom, bytes: stub(bottom, bottomAddress, palette.secondary) },
    // movsd xmmN, [rbp - x] → cvtss2sd xmmN, [rbp - x]
    ...[0, 5, 10].map((delta) => ({
      offset: bodyOffset + loads + delta,
      bytes: Buffer.from([0xf3, 0x0f, 0x5a]),
    })),
  ];
}

// 每条记录在每个架构里都必须精确匹配才会修改；任何一处对不上就整条跳过，不影响其余补丁。
export function codeColorRecords(palette) {
  const hex = (name, source, target) => ({
    name,
    locate: {
      [CPU_TYPE_ARM64]: (data, slice, layout) => locateHexArm64(data, slice, layout, source, target),
      [CPU_TYPE_X86_64]: (data, slice, layout) => locateHexX86(data, slice, layout, source, target),
    },
  });
  return [
    hex("更多菜单选中背景", "#00B176", colorHex(palette.light)),
    hex("语音输入音量条", "#23C891", colorHex(palette.secondary)),
    {
      name: "语音输入悬浮胶囊",
      locate: {
        [CPU_TYPE_ARM64]: (data, slice, layout) => locateGradientArm64(data, slice, layout, palette),
        [CPU_TYPE_X86_64]: (data, slice, layout) => locateGradientX86(data, slice, layout, palette),
      },
    },
  ];
}

export function patchExecutable(data, palette) {
  const output = Buffer.from(data);
  const applied = [];
  const skipped = [];
  const slices = machOSlices(output)
    .filter((slice) => slice.cpuType === CPU_TYPE_ARM64 || slice.cpuType === CPU_TYPE_X86_64)
    .map((slice) => ({ slice, layout: machOLayout(output, slice) }));
  const usable = slices.length > 0 && slices.every(({ layout }) => layout);
  for (const record of codeColorRecords(palette)) {
    const writes = usable
      ? slices.map(({ slice, layout }) => record.locate[slice.cpuType](output, slice, layout))
      : [null];
    if (writes.some((entry) => !entry)) {
      skipped.push(record.name);
      continue;
    }
    for (const { offset, bytes } of writes.flat()) bytes.copy(output, offset);
    applied.push(record.name);
  }
  return { data: output, applied, skipped };
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function run(executable, args, { allowFailure = false, stdio = "pipe" } = {}) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio,
  });
  if (result.error) throw result.error;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status !== 0 && !allowFailure) {
    throw new AccentError(`命令执行失败：${executable} ${args.join(" ")}\n${output}`);
  }
  return { output, status: result.status ?? 1 };
}

function plistValue(plistPath, key) {
  return run("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath]).output;
}

function loadMetadata(appPath) {
  const plistPath = path.join(appPath, "Contents/Info.plist");
  const metadata = {
    bundleIdentifier: plistValue(plistPath, "CFBundleIdentifier"),
    version: plistValue(plistPath, "CFBundleShortVersionString"),
    build: plistValue(plistPath, "CFBundleVersion"),
  };
  if (metadata.bundleIdentifier !== "com.tencent.inputmethod.wetype") {
    throw new AccentError(`不是受支持的微信输入法：${appPath}`);
  }
  return metadata;
}

function validateVersion(metadata) {
  if (!supportsVersion(metadata.version)) {
    throw new AccentError(
      `当前微信输入法 ${metadata.version}（${metadata.build}）低于最低支持版本 ${MINIMUM_WETYPE_VERSION}，或版本号无法识别。没有修改任何文件。`,
    );
  }
}

function assetsPath(appPath) {
  return path.join(appPath, "Contents/Resources/Assets.car");
}

function executablePath(appPath) {
  return path.join(appPath, "Contents/MacOS/WeType");
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function writeAtomic(filePath, data, sourceStat = null) {
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(temporaryPath, data);
    if (sourceStat) {
      fs.chmodSync(temporaryPath, sourceStat.mode);
      fs.chownSync(temporaryPath, sourceStat.uid, sourceStat.gid);
    }
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function writeState(state) {
  fs.mkdirSync(SUPPORT_PATH, { recursive: true });
  writeAtomic(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

function targetUserID() {
  return Number(process.env.SUDO_UID ?? process.getuid?.() ?? 0);
}

function weTypePIDs(userID, appPath) {
  const executable = path.join(path.resolve(appPath), "Contents/MacOS/WeType");
  const { output } = run("/bin/ps", ["-axo", "uid=,pid=,command="], { allowFailure: true });
  const pids = new Set();
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (match && Number(match[1]) === userID && match[3] === executable) pids.add(match[2]);
  }
  return pids;
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isRunning(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(pid) {
  for (let index = 0; index < 20 && isRunning(pid); index += 1) sleep(250);
}

function restartWeType(appPath) {
  const userID = targetUserID();
  const oldPIDs = weTypePIDs(userID, appPath);
  for (const pid of oldPIDs) {
    try {
      process.kill(Number(pid), "SIGTERM");
    } catch {}
    waitForExit(pid);
    if (isRunning(pid)) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {}
      waitForExit(pid);
    }
  }

  if (process.geteuid?.() === 0 && userID !== 0) {
    run("/bin/launchctl", [
      "asuser",
      String(userID),
      "/usr/bin/sudo",
      "-u",
      `#${userID}`,
      "/usr/bin/open",
      appPath,
    ]);
  } else {
    run("/usr/bin/open", [appPath]);
  }

  for (let index = 0; index < 20; index += 1) {
    const newPIDs = [...weTypePIDs(userID, appPath)].filter((pid) => !oldPIDs.has(pid));
    if (newPIDs.length > 0) return;
    sleep(250);
  }
  throw new AccentError("补丁写入后微信输入法没有成功重新启动，已尝试恢复原版。");
}

export function permissionResetCommands(userID, isRoot) {
  return PERMISSION_SERVICES.map((service) => {
    const reset = ["/usr/bin/tccutil", "reset", service, BUNDLE_IDENTIFIER];
    if (isRoot && userID !== 0) {
      return {
        service,
        executable: "/bin/launchctl",
        args: ["asuser", String(userID), "/usr/bin/sudo", "-u", `#${userID}`, ...reset],
      };
    }
    return { service, executable: reset[0], args: reset.slice(1) };
  });
}

function resetPermissions() {
  const commands = permissionResetCommands(targetUserID(), process.geteuid?.() === 0);
  const failed = commands
    .filter(({ executable, args }) => run(executable, args, { allowFailure: true }).status !== 0)
    .map(({ service }) => service);
  if (failed.length === 0) {
    console.log(
      "签名已变化，已重置微信输入法的辅助功能和麦克风授权。\n" +
        "下次使用语音输入时，请按系统提示重新允许辅助功能和麦克风。",
    );
    return;
  }
  console.log(
    `签名已变化，但自动重置授权失败（${failed.join("、")}）。如语音输入不可用，请手动运行：\n` +
      failed.map((service) => `  tccutil reset ${service} ${BUNDLE_IDENTIFIER}`).join("\n") +
      "\n然后按系统提示重新允许辅助功能和麦克风。",
  );
}

function backupPath(metadata, sourceHash) {
  return path.join(
    SUPPORT_PATH,
    "Backups",
    `${metadata.version}-${metadata.build}-${sourceHash.slice(0, 12)}`,
    "WeType.app",
  );
}

function validateBackup(candidate, metadata, expectedHash) {
  const backupMetadata = loadMetadata(candidate);
  if (backupMetadata.version !== metadata.version || backupMetadata.build !== metadata.build) {
    throw new AccentError(`备份属于另一版本的微信输入法：${candidate}`);
  }
  const actualHash = sha256(fs.readFileSync(assetsPath(candidate)));
  if (actualHash !== expectedHash) {
    throw new AccentError(`资源哈希不匹配。预期 ${expectedHash}，实际 ${actualHash}。`);
  }
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", candidate]);
}

function ensureBackup(appPath, metadata, sourceHash) {
  const destination = backupPath(metadata, sourceHash);
  if (fs.existsSync(destination)) {
    validateBackup(destination, metadata, sourceHash);
    return destination;
  }
  const parent = path.dirname(destination);
  const temporary = path.join(parent, `.WeType.app.${randomUUID()}.tmp`);
  fs.mkdirSync(parent, { recursive: true });
  try {
    run("/usr/bin/ditto", ["--noextattr", "--noqtn", appPath, temporary]);
    validateBackup(temporary, metadata, sourceHash);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  return destination;
}

function restoreBackup(candidate, appPath, expectedHash, removeState) {
  if (!fs.existsSync(candidate)) throw new AccentError(`找不到原版备份：${candidate}`);
  run("/usr/bin/ditto", ["--noextattr", "--noqtn", candidate, appPath]);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  const actualHash = sha256(fs.readFileSync(assetsPath(appPath)));
  if (actualHash !== expectedHash) {
    throw new AccentError(`资源哈希不匹配。预期 ${expectedHash}，实际 ${actualHash}。`);
  }
  restartWeType(appPath);
  if (removeState) fs.rmSync(STATE_PATH, { force: true });
}

function parseArguments(values) {
  const commands = new Set(["preview", "apply", "status", "restore", "doctor", "help", "version"]);
  const args = {
    command: "help",
    appPath: DEFAULT_APP_PATH,
    color: null,
    dark: null,
    secondary: null,
    background: null,
    yes: false,
  };
  let index = 0;
  if (values[0] && commands.has(values[0])) {
    args.command = values[0];
    index = 1;
  } else if (values[0] === "--help" || values[0] === "-h") {
    return args;
  } else if (values[0] === "--version" || values[0] === "-v") {
    args.command = "version";
    return args;
  } else if (values.length > 0) {
    args.command = "apply";
  }

  const valueOptions = new Map([
    ["--app", "appPath"],
    ["--color", "color"],
    ["--dark", "dark"],
    ["--secondary", "secondary"],
    ["--background", "background"],
  ]);
  while (index < values.length) {
    const value = values[index];
    if (value === "--yes" || value === "-y") {
      args.yes = true;
      index += 1;
      continue;
    }
    if (valueOptions.has(value)) {
      if (index + 1 >= values.length) throw new AccentError(`${value} 缺少参数。`);
      args[valueOptions.get(value)] = values[index + 1];
      index += 2;
      continue;
    }
    if (!value.startsWith("-") && !args.color) {
      args.color = value;
      index += 1;
      continue;
    }
    throw new AccentError(`未知参数：${value}`);
  }
  return args;
}

function printPalette(palette) {
  console.log(`浅色重点色：${colorHex(palette.light)}`);
  console.log(`深色重点色：${colorHex(palette.dark)}`);
  console.log(`次级重点色：${colorHex(palette.secondary)}`);
  console.log(`淡色背景：  ${colorHex(palette.background)}`);
}

async function confirm(prompt, yes) {
  if (yes) return true;
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`${prompt} [y/N] `);
    return answer.trim().toLowerCase() === "y";
  } finally {
    terminal.close();
  }
}

function elevate(originalArguments) {
  const scriptPath = fileURLToPath(import.meta.url);
  const elevatedArguments = originalArguments.includes("--yes")
    ? originalArguments
    : [...originalArguments, "--yes"];
  const result = spawnSync(
    "/usr/bin/sudo",
    [
      "/usr/bin/env",
      "WETYPE_ACCENT_ELEVATED=1",
      process.execPath,
      scriptPath,
      ...elevatedArguments,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function requireAdministrator() {
  if (process.geteuid?.() !== 0) throw new AccentError("此操作需要管理员权限。");
}

function stateForApp(metadata, appPath) {
  const state = loadState();
  if (
    state?.appPath === path.resolve(appPath) &&
    state.version === metadata.version &&
    state.build === metadata.build
  ) {
    return state;
  }
  return null;
}

function applyPatch(args, palette) {
  requireAdministrator();
  const appPath = path.resolve(args.appPath);
  const metadata = loadMetadata(appPath);
  validateVersion(metadata);
  const liveAssets = fs.readFileSync(assetsPath(appPath));
  const liveHash = sha256(liveAssets);
  const appState = stateForApp(metadata, appPath);

  let backup;
  let expectedOriginalHash;
  if (appState) {
    if (
      liveHash !== appState.originalAssetsSHA256 &&
      liveHash !== appState.patchedAssetsSHA256
    ) {
      throw new AccentError(
        `资源哈希不匹配。预期 ${appState.originalAssetsSHA256} 或 ${appState.patchedAssetsSHA256}，实际 ${liveHash}。`,
      );
    }
    backup = appState.backupPath;
    expectedOriginalHash = appState.originalAssetsSHA256;
    validateBackup(backup, metadata, expectedOriginalHash);
  } else {
    backup = ensureBackup(appPath, metadata, liveHash);
    expectedOriginalHash = liveHash;
  }

  const originalAssets = fs.readFileSync(assetsPath(backup));
  const originalHash = sha256(originalAssets);
  if (originalHash !== expectedOriginalHash) {
    throw new AccentError(`资源哈希不匹配。预期 ${expectedOriginalHash}，实际 ${originalHash}。`);
  }

  const patched = patchData(originalAssets, palette);
  const patchedHash = sha256(patched);
  const temporaryCatalog = path.join(os.tmpdir(), `wetype-accent-${randomUUID()}.car`);
  try {
    fs.writeFileSync(temporaryCatalog, patched);
    run("/usr/bin/assetutil", ["--validate-file", temporaryCatalog]);
  } finally {
    fs.rmSync(temporaryCatalog, { force: true });
  }

  const originalExecutablePath = executablePath(backup);
  const executable = patchExecutable(
    fs.existsSync(originalExecutablePath) ? fs.readFileSync(originalExecutablePath) : Buffer.alloc(0),
    palette,
  );

  const state = {
    appPath,
    version: metadata.version,
    build: metadata.build,
    originalAssetsSHA256: originalHash,
    patchedAssetsSHA256: patchedHash,
    backupPath: backup,
    light: colorHex(palette.light),
    dark: colorHex(palette.dark),
    secondary: colorHex(palette.secondary),
    background: colorHex(palette.background),
    appliedAt: new Date().toISOString(),
  };

  try {
    const liveAssetPath = assetsPath(appPath);
    writeAtomic(liveAssetPath, patched, fs.statSync(liveAssetPath));
    if (executable.applied.length > 0) {
      const liveExecutablePath = executablePath(appPath);
      writeAtomic(liveExecutablePath, executable.data, fs.statSync(liveExecutablePath));
    }
    run("/usr/bin/codesign", [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--preserve-metadata=identifier,entitlements",
      appPath,
    ]);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
    writeState(state);
    restartWeType(appPath);
  } catch (error) {
    try {
      restoreBackup(backup, appPath, originalHash, false);
    } catch {}
    fs.rmSync(STATE_PATH, { force: true });
    throw error;
  }
  console.log("补丁已应用，微信输入法已重新启动。");
  if (executable.applied.length > 0) console.log(`已同步代码内置颜色：${executable.applied.join("、")}。`);
  if (executable.skipped.length > 0) {
    console.log(`当前版本未识别到以下代码内置颜色，已跳过（不影响候选窗）：${executable.skipped.join("、")}。`);
  }
  resetPermissions();
}

function restore(args) {
  requireAdministrator();
  const appPath = path.resolve(args.appPath);
  const metadata = loadMetadata(appPath);
  validateVersion(metadata);
  const state = stateForApp(metadata, appPath);
  if (!state) throw new AccentError("找不到与当前微信输入法版本匹配的补丁状态或备份。");
  restoreBackup(state.backupPath, appPath, state.originalAssetsSHA256, true);
  console.log("腾讯原版已恢复并重新启动。");
  resetPermissions();
}

function status(args) {
  const appPath = path.resolve(args.appPath);
  const metadata = loadMetadata(appPath);
  const hash = sha256(fs.readFileSync(assetsPath(appPath)));
  console.log(`微信输入法：${metadata.version}（${metadata.build}）`);
  console.log(`资源 SHA-256：${hash}`);
  const state = stateForApp(metadata, appPath);
  if (hash === KNOWN_220_ASSETS_SHA256) {
    console.log("状态：已验证的腾讯原版资源");
  } else if (state && hash === state.patchedAssetsSHA256) {
    console.log("状态：已由 WeType Accent 修改");
    console.log(`颜色：${state.light} / ${state.dark}`);
    console.log(`备份：${state.backupPath}`);
  } else {
    console.log("状态：未识别为 WeType Accent 补丁");
  }
  const pids = [...weTypePIDs(targetUserID(), appPath)].sort();
  console.log(pids.length ? `进程：当前用户运行中（PID ${pids[0]}）` : "进程：当前用户未运行");
}

function doctor(args) {
  const appPath = path.resolve(args.appPath);
  const metadata = loadMetadata(appPath);
  validateVersion(metadata);
  run("/usr/bin/assetutil", ["--validate-file", assetsPath(appPath)]);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  status(args);
  console.log("诊断：资源和代码签名验证通过。");
}

function help() {
  console.log(`WeType Accent — 自定义 macOS 微信输入法候选窗重点色

用法：
  npx wetype-accent --color '#007AFF'
  npx wetype-accent preview --color '#007AFF'
  npx wetype-accent status
  npx wetype-accent restore
  npx wetype-accent doctor

全局安装：
  npm install --global wetype-accent
  pnpm add --global wetype-accent

高级颜色参数：--dark '#0A84FF' --secondary '#409CFF' --background '#E8F2FF'
当前支持：微信输入法 >= ${MINIMUM_WETYPE_VERSION}

apply 和 restore 会在确认后自动请求管理员权限，请勿使用 sudo npx。`);
}

async function main() {
  const originalArguments = process.argv.slice(2);
  const args = parseArguments(originalArguments);
  switch (args.command) {
    case "preview": {
      if (!args.color) throw new AccentError("缺少 --color 参数。");
      printPalette(derivePalette(args));
      break;
    }
    case "apply": {
      if (!args.color) throw new AccentError("缺少 --color 参数。");
      const palette = derivePalette(args);
      if (!process.env.WETYPE_ACCENT_ELEVATED) printPalette(palette);
      if (!(await confirm("这会备份并重新签名微信输入法，继续吗？", args.yes))) {
        console.log("已取消，没有修改任何文件。");
        break;
      }
      if (process.geteuid?.() !== 0) process.exitCode = elevate(originalArguments);
      else applyPatch(args, palette);
      break;
    }
    case "restore": {
      if (!(await confirm("将恢复腾讯原版微信输入法，继续吗？", args.yes))) {
        console.log("已取消。");
        break;
      }
      if (process.geteuid?.() !== 0) process.exitCode = elevate(originalArguments);
      else restore(args);
      break;
    }
    case "status":
      status(args);
      break;
    case "doctor":
      doctor(args);
      break;
    case "version":
      console.log(`wetype-accent ${VERSION}`);
      break;
    default:
      help();
  }
}

const isDirectRun =
  process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
}
