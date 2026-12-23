import { EXIT } from '../errors.mjs';
import { withLuna } from '../luna.mjs';

export async function runDevices(opts) {
  const data = await withLuna(opts, async (luna) => {
    // Null, not an empty list, where LUNA does not say.
    let drivers;
    try {
      await luna.drivers.load();
      drivers = (luna.drivers.connected.value ?? []).map((d) => ({
        id: d.id ?? null,
        name: d.name ?? null,
        type: d.type ?? null,
        numInputs: d.num_inputs ?? null,
        numOutputs: d.num_outputs ?? null,
      }));
    } catch {
      drivers = null;
    }

    let devices = [];
    try {
      await luna.devices.load();
      for (const dev of luna.devices.items) {
        await dev.load({ children: false, commands: false, flatvalue: true }).catch(() => undefined);
        const outputs = [];
        try {
          await dev.outputs.load();
          for (const out of dev.outputs.items) {
            const rawIoType = out.ioType.value ?? out.property('IOType').value;
            const ioType = Array.isArray(rawIoType)
              ? rawIoType
              : typeof rawIoType === 'string' && rawIoType
                ? [rawIoType]
                : [];
            outputs.push({
              id: out.id,
              name: out.name.value ?? null,
              stemFormat: out.stemFormat.value ?? null,
              inUse: out.inUse.value ?? null,
              ioType,
            });
          }
        } catch {
          // Some devices (such as virtual MIDI-only devices) do not expose outputs.
        }
        if (outputs.length > 0 || dev.name.value) {
          devices.push({
            id: dev.id,
            name: dev.name.value ?? null,
            outputs,
          });
        }
      }
    } catch {
      devices = null;
    }

    return { drivers, devices };
  });

  return { exitCode: EXIT.OK, data };
}

export function formatDevices(data) {
  const lines = [`Connected drivers (${data.drivers?.length ?? 'unknown'}):`];
  if (!data.drivers) {
    lines.push('  (unavailable)');
  } else if (data.drivers.length === 0) {
    lines.push('  (none)');
  } else {
    for (const d of data.drivers) {
      lines.push(`  - ${d.name ?? '(unnamed)'} [${d.type ?? 'unknown'}] in=${d.numInputs ?? '?'} out=${d.numOutputs ?? '?'}`);
    }
  }

  lines.push('');
  if (!data.devices) {
    lines.push('Device outputs:', '  (unavailable)');
    return lines.join('\n');
  }
  const withOutputs = data.devices.filter((d) => d.outputs.length > 0);
  lines.push(`Device outputs (${withOutputs.length} device${withOutputs.length === 1 ? '' : 's'} with outputs):`);
  if (withOutputs.length === 0) {
    lines.push('  (none)');
  } else {
    for (const dev of withOutputs) {
      lines.push(`  ${dev.name ?? dev.id}:`);
      for (const o of dev.outputs) {
        const io = o.ioType.length ? ` IOType=${o.ioType.join(',')}` : '';
        const use = o.inUse === null ? '' : o.inUse ? ' in_use=true' : ' in_use=false';
        lines.push(`    - ${o.name ?? o.id} [${o.stemFormat ?? 'unknown'}]${use}${io}`);
      }
    }
  }

  return lines.join('\n');
}
