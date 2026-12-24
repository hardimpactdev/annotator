fn main() {
    println!("cargo:rerun-if-changed=src/listener.c");
    cc::Build::new().file("src/listener.c").compile("listener");
}
