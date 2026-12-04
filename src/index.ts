import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';
import * as io from '@actions/io';
import * as path from 'path';
import * as fs from 'fs';

const main = async () => {
    try {
        await run();
    } catch (error) {
        core.setFailed(error);
    }
}

main();

async function run(): Promise<void> {
    let version = (core.getInput('version') || 'latest').trim().toLowerCase();
    if (version === 'latest') {
        version = '';
    } else if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
        throw new Error(`Invalid version string: ${version}`);
    }
    let cm = 'cm';
    let installedVersion = await getInstalledVersion(cm);
    if (installedVersion && version && version !== installedVersion) {
        core.info(`Installed version ${installedVersion} does not match requested version ${version}`);
    }
    if (!installedVersion || (version && version !== installedVersion)) {
        // the installed binary, so an older cm earlier on PATH is not the one probed
        cm = (await install(version)) ?? cm;
        installedVersion = await getInstalledVersion(cm);
    }
    if (!installedVersion) {
        throw new Error('Failed to call cm command after install!');
    }
    if (version && version !== installedVersion) {
        throw new Error(`Installed version ${installedVersion} does not match requested version ${version}`);
    }
    const cmPath = cm === 'cm' ? await io.which(cm, true) : cm;
    core.info(`PLASTIC_SCM_PATH -> ${cmPath}`);
    core.exportVariable('PLASTIC_SCM_PATH', cmPath);
    core.setOutput('path', cmPath);
    core.setOutput('version', installedVersion);
}

async function getInstalledVersion(cm: string): Promise<string | undefined> {
    let output = '';
    try {
        await exec.exec(cm, ['version'], {
            listeners: {
                stdout: (data: Buffer) => {
                    output += data.toString();
                }
            }
        });
    } catch (error) {
        return undefined;
    }
    const versionMatch = output.match(/\d+\.\d+\.\d+\.\d+/);
    return versionMatch ? versionMatch[0] : output.trim();
}

function getTempDirectory(): string {
    return process.env['RUNNER_TEMP'] || '';
}

async function install(version: string): Promise<string | undefined> {
    switch (process.platform) {
        case 'win32': await installWindows(version); return undefined;
        case 'darwin': await installMac(version); return undefined;
        case 'linux': return await installLinux(version);
    }
}

async function getDownloadUrl(version: string): Promise<[string, string]> {
    switch (process.platform) {
        case 'win32': return [`https://www.plasticscm.com/download/downloadinstaller/${version}/plasticscm/windows/cloudedition`, `unity-vcs-${version}-win.exe`];
        case 'darwin': return [`https://www.plasticscm.com/download/downloadinstaller/${version}/plasticscm/macosx/cloudedition`, `unity-vcs-${version}-mac.pkg.zip`];
        default: throw new Error(`Unsupported platform: ${process.platform}`);
    }
}

async function getToolLatestVersion(): Promise<string> {
    core.info('Getting latest version...');
    const response = await fetch('https://www.plasticscm.com/download');
    const body = await response.text();
    const versionMatch = body.match(/<strong>Version:\s*<\/strong>(\d+\.\d+\.\d+\.\d+)/);
    if (!versionMatch) {
        throw new Error('Failed to parse version');
    }
    const version = versionMatch[1];
    core.info(`Latest version: ${version}`);
    return version;
}

async function installWindows(version: string) {
    if (!version) {
        version = await getToolLatestVersion();
    }
    const [url, archiveName] = await getDownloadUrl(version);
    core.info(`Downloading ${archiveName} from ${url}...`);
    const installerPath = path.join(getTempDirectory(), archiveName);
    const downloadPath = await tc.downloadTool(url, installerPath);
    await exec.exec(`cmd`, ['/c', downloadPath, '--mode', 'unattended', '--unattendedmodeui', 'none']);
    await fs.promises.unlink(downloadPath);
    core.addPath('C:\\Program Files\\PlasticSCM5\\client');
}

async function installMac(version: string) {
    if (!version) {
        version = await getToolLatestVersion();
    }
    const [url, archiveName] = await getDownloadUrl(version);
    core.info(`Downloading ${archiveName} from ${url}...`);
    const installerPath = path.join(getTempDirectory(), archiveName);
    const downloadPath = await tc.downloadTool(url, installerPath);
    const expandedPath = await tc.extractZip(downloadPath);
    const pkgPaths: string[] = (await fs.promises.readdir(expandedPath))
        .filter(name => name.endsWith('.pkg'))
        .map(name => path.join(expandedPath, name));
    if (!pkgPaths || pkgPaths.length === 0) {
        throw new Error('Failed to find the installer package');
    }
    await exec.exec('sudo', ['installer', '-pkg', pkgPaths[0], '-target', '/Applications']);
    await fs.promises.unlink(downloadPath);
}

async function installLinux(version: string) {
    // the deb version carries a revision suffix (11.0.16.10484-1) and every
    // dependency is pinned to the same version, so pin the whole set
    const packages = [
        'plasticscm-cloud',
        'plasticscm-client-complete',
        'plasticscm-client-core',
        'plasticscm-client-gui',
        'plasticscm-server-core',
        'plasticscm-theme',
    ];
    const installArgs = version ? packages.map(p => `${p}=${version}-*`) : [packages[0]];
    // drop the v1 repository first: it now returns 403 and fails apt-get update
    await exec.exec('sudo', ['rm', '-f', '/etc/apt/sources.list.d/plasticscm-stable.list']);
    await exec.exec('sudo', ['apt-get', 'update']);
    await exec.exec('sudo', ['apt-get', 'install', '-y', 'apt-transport-https']);
    // https://docs.unity.com/en-us/unity-version-control/install-uvcs-on-linux
    const keyring = '/etc/apt/keyrings/uvcs.gpg';
    const keyPath = path.join(getTempDirectory(), 'uvcs-public.key');
    await tc.downloadTool('https://uvcs.unity3d.com/linux/keys/public', keyPath);
    await exec.exec('sudo', ['install', '-d', '-m', '0755', '/etc/apt/keyrings']);
    await exec.exec('sudo', ['gpg', '--batch', '--yes', '--dearmor', '-o', keyring, keyPath]);
    await exec.exec('sudo', ['chmod', '0644', keyring]);
    await fs.promises.unlink(keyPath);
    await exec.exec('sudo', ['sh', '-c', `echo "deb [arch=amd64 signed-by=${keyring}] https://uvcs.unity3d.com/linux/repos/deb stable main" > /etc/apt/sources.list.d/uvcs.list`]);
    await exec.exec('sudo', ['apt-get', 'update']);
    await exec.exec('sudo', ['apt-get', 'install', '-y', '--allow-downgrades', ...installArgs]);
    // apt installs cm to /usr/bin; a folder holding only a link to it goes first on PATH, so later steps run this cm
    // too, without putting all of /usr/bin ahead of other tools
    const cm = '/usr/bin/cm';
    const linkDirectory = path.join(getTempDirectory(), 'setup-plastic-scm-bin');
    const link = path.join(linkDirectory, 'cm');
    await fs.promises.mkdir(linkDirectory, { recursive: true });
    await fs.promises.rm(link, { force: true });
    await fs.promises.symlink(cm, link);
    core.addPath(linkDirectory);
    return cm;
}
