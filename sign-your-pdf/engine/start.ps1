# Compiles the engine with the C# compiler built into Windows and starts it.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'SignYourPdf.cs'))

try {
    Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies 'System.Windows.Forms'
} catch {
    Write-Host ''
    Write-Host 'Sign Your PDF could not start: the engine failed to compile.' -ForegroundColor Red
    Write-Host $_.Exception.Message
    exit 1
}

exit [SignYourPdf.Program]::Run($root)
