const { backend } = await (await fetch('http://127.0.0.1:47615/job')).json();
await import(backend === 'webgpu' ? './bench-webgpu.js' : './bench.js');
