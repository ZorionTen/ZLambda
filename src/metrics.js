import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

function detectClockTicks() {
  try {
    const out = execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 2000 }).trim();
    const value = Number.parseInt(out, 10);
    if (Number.isInteger(value) && value > 0) return value;
  } catch {
    // fall through to default
  }
  return 100;
}

export class MetricsCollector {
  constructor({ clockTicks, pageSize = 4096 } = {}) {
    this.clockTicks = Number.isInteger(clockTicks) && clockTicks > 0 ? clockTicks : detectClockTicks();
    this.pageSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 4096;
    this.prevSamples = new Map();
    this.procAvailable = fs.existsSync('/proc');
  }

  sampleService(route, rootPid) {
    if (!rootPid || !this.procAvailable) return null;
    let entries;
    try {
      entries = fs.readdirSync('/proc', { withFileTypes: true });
    } catch {
      return null;
    }

    let rssPages = 0;
    let ticks = 0;
    let matched = 0;

    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
      let stat;
      try {
        stat = fs.readFileSync(`/proc/${entry.name}/stat`, 'utf8');
      } catch {
        continue; // process exited or unreadable
      }
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx === -1) continue;
      const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
      if (fields.length <= 21) continue;
      const pgrp = Number(fields[2]);
      if (pgrp !== rootPid) continue;
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      const rss = Number(fields[21]);
      if (!Number.isFinite(utime) || !Number.isFinite(stime) || !Number.isFinite(rss)) continue;
      matched += 1;
      if (rss > 0) rssPages += rss;
      ticks += utime + stime;
    }

    if (matched === 0) return null;

    const memoryBytes = rssPages * this.pageSize;
    const nowMs = Date.now();
    const nowSec = nowMs / 1000;
    const key = `${route}:${rootPid}`;
    const previous = this.prevSamples.get(key);

    let cpuPercent = 0;
    if (previous) {
      const deltaSeconds = nowSec - previous.ts;
      const deltaTicks = ticks - previous.ticks;
      if (deltaSeconds > 0 && deltaTicks > 0) {
        cpuPercent = (deltaTicks / (deltaSeconds * this.clockTicks)) * 100;
      }
    }
    if (!Number.isFinite(cpuPercent) || cpuPercent < 0) cpuPercent = 0;
    this.prevSamples.set(key, { ticks, ts: nowSec });

    return { memoryBytes, cpuPercent };
  }

  prune(activeKeys) {
    const keep = activeKeys instanceof Set ? activeKeys : new Set(activeKeys || []);
    for (const key of [...this.prevSamples.keys()]) {
      if (!keep.has(key)) this.prevSamples.delete(key);
    }
  }
}
