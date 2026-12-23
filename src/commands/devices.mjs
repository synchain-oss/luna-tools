import { EXIT } from '../errors.mjs';
import { withLuna } from '../luna.mjs';

export async function runDevices(opts) {
  const data = await withLuna(opts, async (luna) => {
    // Null, not an empty list, where LUNA does not say.
    let drivers;
    try {
      await luna.drivers.load();
      drivers =
        luna.drivers.connected.value?.map((d) => ({
          id: d.id ?? null,
          name: d.name ?? null,
          type: d.type ?? null,
          numInputs: d.num_inputs ?? null,
          numOutputs: d.num_outputs ?? null,
        })) ?? null;
    } catch {
      drivers = null;
    }

    let devices = [];
    try {
      await luna.devices.load();
      for (const dev of luna.devices.items) {
        const known = await dev.load({ children: false, commands: false, flatvalue: true }).then(() => true, () => false);
        let outputs;
        try {
          await dev.outputs.load();
          outputs = dev.outputs.items.map((out) => {
            const rawIoType = out.ioType.value ?? out.property('IOType').value ?? null;
            return {
              id: out.id,
              name: out.name.value ?? null,
              stemFormat: out.stemFormat.value ?? null,
              inUse: out.inUse.value ?? null,
              ioType: rawIoType === null || Array.isArray(rawIoType) ? rawIoType : [rawIoType].filter(Boolean),
            };
          });
        } catch {
          // No answer, or a refusal: some devices (such as virtual MIDI-only devices) do not expose outputs.
          outputs = null;
        }
        // Left out only if LUNA did answer, and the device has neither a name nor outputs.
        if (!known || !outputs || outputs.length > 0 || dev.name.value) {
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
  const shown = data.devices.filter((d) => d.outputs?.length !== 0);
  const count = shown.filter((d) => d.outputs).length;
  lines.push(`Device outputs (${count} device${count === 1 ? '' : 's'} with outputs):`);
  if (shown.length === 0) {
    lines.push('  (none)');
  } else {
    for (const dev of shown) {
      lines.push(`  ${dev.name ?? dev.id}:`);
      if (!dev.outputs) lines.push('    (unavailable)');
      for (const o of dev.outputs ?? []) {
        const io = o.ioType?.length ? ` IOType=${o.ioType.join(',')}` : '';
        const use = o.inUse === null ? '' : o.inUse ? ' in_use=true' : ' in_use=false';
        lines.push(`    - ${o.name ?? o.id} [${o.stemFormat ?? 'unknown'}]${use}${io}`);
      }
    }
  }

  return lines.join('\n');
}
