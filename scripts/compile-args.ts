/**
 * The one command that builds the adec executable (#72), after `bun`. `--aot` turns `.env` loading off, but the npm launcher
 * loads `.env` from the working directory, so without the flag an ADEC_HOME or provider key kept there would be ignored.
 */
export const compileArgs = (outfile: string): string[] => ["build", "--compile", "--aot", "--compile-autoload-dotenv", "bin/adec.js", "--outfile", outfile];
