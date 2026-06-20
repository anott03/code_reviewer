import * as fs from 'fs';
import * as yaml from 'yaml';
import * as core from '@actions/core';
import { Effect } from 'effect';
import { trySync } from './runtime';

export interface Config {
  style_guide_url: string;
  model: string;
  gateway_id: string;
  ignore: string[];
}

const DEFAULTS = {
  model: '@cf/moonshotai/kimi-k2.6',
  gateway_id: 'default',
};

export function loadConfig(path: string): Effect.Effect<Config, Error> {
  return trySync(() => {
    core.info(`Loading config from ${path}`);
    if (!fs.existsSync(path)) {
      throw new Error(`Config file not found: ${path}`);
    }

    const raw = fs.readFileSync(path, 'utf8');
    const parsed = yaml.parse(raw) ?? {};

    if (!parsed.style_guide_url || typeof parsed.style_guide_url !== 'string') {
      throw new Error('Missing required config field: style_guide_url');
    }

    return {
      style_guide_url: parsed.style_guide_url,
      model: typeof parsed.model === 'string' ? parsed.model : DEFAULTS.model,
      gateway_id: typeof parsed.gateway_id === 'string' ? parsed.gateway_id : DEFAULTS.gateway_id,
      ignore: Array.isArray(parsed.ignore)
        ? parsed.ignore.filter((i: unknown): i is string => typeof i === 'string')
        : [],
    };
  });
}
