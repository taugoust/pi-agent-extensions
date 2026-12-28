{ pkgs }:
let
  archives = {
    "@modelcontextprotocol/sdk" = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@modelcontextprotocol/sdk/-/sdk-1.25.2.tgz";
      hash =
        "sha512-LZFeo4F9M5qOhC/Uc1aQSrBHxMrvxett+9KLHt7OhcExtoiRN9DKgbZffMP/nxjutWDQpfMDfP3nkHI4X9"
        + "ijww==";
    };
    zod = pkgs.fetchurl {
      url = "https://registry.npmjs.org/zod/-/zod-4.3.5.tgz";
      hash =
        "sha512-k7Nwx6vuWx1IJ9Bjuf4Zt1PEllcwe7cls3VNzm4CQ1/hgtFUK2bRNG3rvnpPUhFjmqJKAKtjV576KnUkHo"
        + "cg/g==";
    };
    json-schema-typed = pkgs.fetchurl {
      url = "https://registry.npmjs.org/json-schema-typed/-/json-schema-typed-8.0.2.tgz";
      hash =
        "sha512-fQhoXdcvc3V28x7C7BMs4P5+kNlgUURe2jmUT1T//oBRMDrqy1QPelJimwZGo7Hg9VPV3EQV5Bnq4hbFy2"
        + "vetA==";
    };
    "@types/node" = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@types/node/-/node-24.10.1.tgz";
      hash =
        "sha512-GNWcUTRBgIRJD5zj+Tq0fKOJ5XZajIiBroOF0yvj2bSU1WvNdYS/dn9UxwsujGW4JX06dnHyjV2y9rRay"
        + "bH0iQ==";
    };
    undici-types = pkgs.fetchurl {
      url = "https://registry.npmjs.org/undici-types/-/undici-types-7.16.0.tgz";
      hash =
        "sha512-Zz+aZWSj8LE6zoxD+xrjh4VfkIG8Ya6LvYkZqtUQGJPZjYl53ypCaUwWqo7eI0x66KBGeRo+mlBEkMSe"
        + "SZ38Nw==";
    };
    "@mozilla/readability" = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@mozilla/readability/-/readability-0.5.0.tgz";
      hash =
        "sha512-Z+CZ3QaosfFaTqvhQsIktyGrjFjSC0Fa4EMph4mqKnWhmyoGICsV/8QK+8HpXut6zV7zwfWwqDmEjtk1"
        + "Qf6EgQ==";
    };
    jsdom = pkgs.fetchurl {
      url = "https://registry.npmjs.org/jsdom/-/jsdom-26.1.0.tgz";
      hash =
        "sha512-Cvc9WUhxSMEo4McES3P7oK3QaXldCfNWp7pl2NNeiIFlCoLr3kfq9kb1fxftiwk1FLV7CvpvDfonxtzUD"
        + "eSOPg==";
    };
    "@narumitw/pi-tui-kit" = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@narumitw/pi-tui-kit/-/pi-tui-kit-0.65.6.tgz";
      hash =
        "sha512-uy+JGV/GamhLGamN932ZXEuBwfqsp6j+A7H0Qzjzn8ha+NDAEmKXk2nlmVpvnxeqEsu9zX0B0wQ2p9C8+"
        + "XOZiQ==";
    };
  };
in
pkgs.runCommand "pi-production-type-dependencies" { } (
  pkgs.lib.concatStringsSep "\n" (
    pkgs.lib.mapAttrsToList (name: archive: ''
      mkdir -p "$out/${name}"
      tar -xzf ${archive} --strip-components=1 -C "$out/${name}"
    '') archives
  )
)
