fn main() {
    let code = riffet_mux::cli::run_cli(std::env::args());
    std::process::exit(code);
}
