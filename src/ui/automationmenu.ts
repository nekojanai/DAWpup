import { TICKS_PER_BAR } from '../core/constants';
import {
  SAMPLER_AUTOMATION_PARAMS,
  SYNTH_AUTOMATION_PARAMS,
  automationTargetLabel,
  createAutomationClip,
  freePlaylistTrack,
  type AutomationTarget,
} from '../core/automation';
import { FX_DEFS } from '../core/fx';
import { type MenuItem } from './menu';
import type { AppCtx } from '../app/actions';

/**
 * One picker for every automatable value in the project: master, every mixer
 * track (volume/pan/insert gain/FX parameters), every channel
 * (volume/pan/synth/sampler). Knob context menus and the playlist's + Auto
 * button both open this, so there is no second, incomplete list anywhere.
 */
export function automationMenu(ctx: AppCtx): MenuItem[] {
  const project = ctx.store.project;
  const masterInserts: MenuItem[] =
    project.masterFx.length === 0
      ? [{ label: 'No master inserts', disabled: true }]
      : project.masterFx.map((fx) => {
          const def = FX_DEFS[fx.type];
          return {
            label: def.label,
            submenu: [
              { label: 'Gain', action: () => automateNow(ctx, { kind: 'masterFxGain', fxId: fx.id }) },
              { separator: true },
              ...def.params
                .filter((param) => !param.options)
                .map((param) => ({
                  label: param.label,
                  action: () => automateNow(ctx, { kind: 'masterFxParam', fxId: fx.id, paramKey: param.key }),
                })),
            ],
          };
        });
  return [
    { label: 'Master volume', action: () => automateNow(ctx, { kind: 'masterVolume' }) },
    { label: 'Master inserts', submenu: masterInserts },
    { separator: true },
    { label: 'Mixer tracks', submenu: mixerTargets(ctx) },
    { label: 'Channels', submenu: channelTargets(ctx) },
  ];
}

function mixerTargets(ctx: AppCtx): MenuItem[] {
  const project = ctx.store.project;
  const items: MenuItem[] = [];
  project.mixerTracks.forEach((track, index) => {
    const fxItems: MenuItem[] =
      track.fx.length === 0
        ? [{ label: 'No inserts', disabled: true }]
        : track.fx.map((fx) => {
            const def = FX_DEFS[fx.type];
            const params: MenuItem[] = [
              {
                label: 'Insert gain',
                action: () => automateNow(ctx, { kind: 'fxGain', track: index, fxId: fx.id }),
              },
              { separator: true },
              ...def.params
                .filter((param) => !param.options)
                .map((param) => ({
                  label: param.label,
                  action: () =>
                    automateNow(ctx, {
                      kind: 'fxParam',
                      track: index,
                      fxId: fx.id,
                      paramKey: param.key,
                    }),
                })),
            ];
            return { label: `${index + 1} · ${def.label}`, submenu: params };
          });
    items.push({
      label: `${index + 1} · ${track.name}`,
      submenu: [
        { label: 'Volume', action: () => automateNow(ctx, { kind: 'trackVolume', track: index }) },
        { label: 'Pan', action: () => automateNow(ctx, { kind: 'trackPan', track: index }) },
        { label: 'Stereo separation', action: () => automateNow(ctx, { kind: 'trackStereoSep', track: index }) },
        { separator: true },
        { label: 'Inserts', submenu: fxItems },
        {
          label: 'Sends',
          submenu:
            track.sends.length === 0
              ? [{ label: 'No sends', disabled: true }]
              : track.sends.map((send) => {
                  const destination = project.mixerTracks[send.track];
                  return {
                    label: `${send.track + 1}. ${destination?.name ?? 'Track'}${send.sidechain ? ' (SC)' : ''}`,
                    action: () => automateNow(ctx, { kind: 'sendAmount', track: index, sendId: send.id }),
                  };
                }),
        },
      ],
    });
  });
  return items;
}

function channelTargets(ctx: AppCtx): MenuItem[] {
  const project = ctx.store.project;
  return project.channels.map((channel) => {
    const params = channel.kind === 'synth' ? SYNTH_AUTOMATION_PARAMS : SAMPLER_AUTOMATION_PARAMS;
    const kind = channel.kind === 'synth' ? 'synthParam' : 'samplerParam';
    return {
      label: channel.name,
      submenu: [
        { label: 'Volume', action: () => automateNow(ctx, { kind: 'channelVolume', channelId: channel.id }) },
        { label: 'Pan', action: () => automateNow(ctx, { kind: 'channelPan', channelId: channel.id }) },
        { separator: true },
        {
          label: channel.kind === 'synth' ? 'Synth' : 'Sampler',
          submenu: Object.entries(params).map(([key, def]) => ({
            label: def.label,
            action: () => automateNow(ctx, { kind, channelId: channel.id, paramKey: key }),
          })),
        },
      ],
    };
  });
}

/**
 * Create an automation clip for `target` at the playhead on a free playlist
 * track, select it and report the target label.
 */
export function automateNow(ctx: AppCtx, target: AutomationTarget): number | null {
  const store = ctx.store;
  const position = ctx.engine.isPlaying ? ctx.engine.positionTicks() : store.transport.position;
  const atTick = Math.max(0, Math.round(position));
  const length = TICKS_PER_BAR * 4;
  const label = automationTargetLabel(store.project, target);
  let created = 0;
  store.edit((project) => {
    const clip = createAutomationClip(project, {
      target,
      track: freePlaylistTrack(project, atTick, length),
      start: atTick,
      length,
    });
    created = clip.id;
  }, `Automate ${label}`);
  store.selectedAutomationIds = new Set([created]);
  store.selectedClipIds.clear();
  store.emit('selection');
  ctx.toast(
    `Automation clip created · ${label}${store.transport.mode === 'song' ? '' : ' - switch to SONG (L) to hear it'}`,
  );
  return created;
}
