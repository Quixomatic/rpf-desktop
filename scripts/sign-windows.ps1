<#
.SYNOPSIS
    Signs Windows binaries with Azure Artifact Signing, or checks that they are signed (D4).

.DESCRIPTION
    -Mode sign: signs every listed file that doesn't already carry a valid Authenticode signature (files a vendor
    signed, such as Microsoft's, keep their signature). The account comes from the environment:
    AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_PROFILE. Credentials come from the Azure
    credential chain of the TrustedSigning module (in CI: the Azure CLI, logged in with GitHub OIDC).

    -Mode verify: fails unless every listed file has a valid, timestamped signature; with -Publisher, the files this
    build signed must be signed by that publisher (vendor-signed files are listed but not held to it).

    build-desktop-artifact.ts calls this for the native files of the rpf sidecar (electron-builder only signs the
    app's own folder and app.asar.unpacked) and to check the finished build.

.PARAMETER Mode
    sign or verify.

.PARAMETER ListFile
    A UTF-8 text file with one absolute path per line.

.PARAMETER Publisher
    verify: the expected signer's common name (e.g. "James Freund").
#>
param(
    [Parameter(Mandatory = $true)][ValidateSet('sign', 'verify')][string]$Mode,
    [Parameter(Mandatory = $true)][string]$ListFile,
    [string]$Publisher = ''
)
$ErrorActionPreference = 'Stop'

$files = @(Get-Content -LiteralPath $ListFile -Encoding UTF8 | Where-Object { $_.Trim() -ne '' })
if ($files.Count -eq 0) {
    Write-Host '[sign-windows] nothing to do'
    exit 0
}

<#
.SYNOPSIS
    The signer's common name of a signature, or '' when unsigned.
.PARAMETER Signature
    a Get-AuthenticodeSignature result
#>
function Get-SignerName($Signature) {
    if ($null -eq $Signature.SignerCertificate) { return '' }
    return $Signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
}

if ($Mode -eq 'sign') {
    foreach ($name in 'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE') {
        if (-not [Environment]::GetEnvironmentVariable($name)) { throw "[sign-windows] $name is not set" }
    }
    $todo = @()
    foreach ($f in $files) {
        $sig = Get-AuthenticodeSignature -LiteralPath $f
        if ($sig.Status -eq 'Valid') {
            Write-Host "[sign-windows] keeps its signature ($(Get-SignerName $sig)): $f"
        } else {
            $todo += $f
        }
    }
    if ($todo.Count -eq 0) { exit 0 }
    # The same module electron-builder installs for azureSignOptions (it wraps signtool and Microsoft's signing dlib).
    if (-not (Get-Module -ListAvailable -Name TrustedSigning)) {
        try { Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope CurrentUser | Out-Null } catch { }
        Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force -Repository PSGallery -Scope CurrentUser
    }
    foreach ($f in $todo) {
        Write-Host "[sign-windows] signing $f"
        Invoke-TrustedSigning -Endpoint $env:AZURE_SIGNING_ENDPOINT -CodeSigningAccountName $env:AZURE_SIGNING_ACCOUNT `
            -CertificateProfileName $env:AZURE_SIGNING_PROFILE -Files $f -FileDigest SHA256 `
            -TimestampRfc3161 'http://timestamp.acs.microsoft.com' -TimestampDigest SHA256
        $sig = Get-AuthenticodeSignature -LiteralPath $f
        if ($sig.Status -ne 'Valid') { throw "[sign-windows] $f is not validly signed after signing: $($sig.Status) $($sig.StatusMessage)" }
    }
    exit 0
}

# verify
$bad = @()
foreach ($f in $files) {
    $sig = Get-AuthenticodeSignature -LiteralPath $f
    $signer = Get-SignerName $sig
    $stamped = $null -ne $sig.TimeStamperCertificate
    Write-Host ("[sign-windows] {0,-6} {1,-24} timestamp={2,-5} {3}" -f $sig.Status, $signer, $stamped, $f)
    if ($sig.Status -ne 'Valid' -or -not $stamped) { $bad += $f; continue }
    # Vendor-signed files (Microsoft's runtime DLLs) keep their own publisher; only ours are held to -Publisher.
    $isVendor = $signer -like 'Microsoft*'
    if ($Publisher -and -not $isVendor -and $signer -ne $Publisher) { $bad += $f }
}
if ($bad.Count -gt 0) {
    Write-Host "[sign-windows] not signed as expected:`n  $($bad -join "`n  ")"
    exit 1
}
Write-Host "[sign-windows] all $($files.Count) files are signed and timestamped"
exit 0
