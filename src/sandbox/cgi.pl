# Runs a CGI script as a PSGI app (the same job as CGI::Emulate::PSGI).
# Which script to run comes in SCRIPT_NAME; src/sandbox/cgi.ts decides that before Perl is called.
# Every request gets a fresh interpreter, so the script is simply run with `do`.
package PerlDeploy::CGI;
use strict;
use warnings;

sub app {
    # exit() must not end the interpreter. Turn it into an exception before any script is compiled
    no warnings 'once';
    *CORE::GLOBAL::exit = sub { die bless({ code => $_[0] // 0 }, 'PerlDeploy::Exit') };

    return sub {
        my ($env) = @_;
        my $script = $env->{SCRIPT_NAME};
        $script =~ s{^/~[^/]+}{};    # the /~name prefix of path-style URLs is not part of the file path
        $script =~ s{^/+}{};
        my ($dir, $file) = $script =~ m{^(.*/)?([^/]+)$};
        $dir = '/app/' . ($dir // '');
        chdir $dir or die "cannot chdir to $dir: $!";

        local %ENV = (
            %ENV,
            GATEWAY_INTERFACE => 'CGI/1.1',
            SERVER_SOFTWARE   => 'Perl Deploy',
            SCRIPT_FILENAME   => $dir . $file,
            HTTPS             => ($env->{'psgi.url_scheme'} eq 'https' ? 'on' : 'off'),
            (map { $_ => $env->{$_} } grep { !ref $env->{$_} && !/^psgi/ && defined $env->{$_} } keys %$env),
        );

        # The request body goes to STDIN, and STDOUT goes to a buffer
        my $input = do { local $/; my $fh = $env->{'psgi.input'}; <$fh> } // '';
        my $output = '';
        my $error;
        {
            local *STDIN;
            local *STDOUT;
            open STDIN, '<', \$input or die "cannot open STDIN: $!";
            open STDOUT, '>', \$output or die "cannot open STDOUT: $!";
            local $0 = $file;
            # Run the script inside a sub that has no arguments. Old scripts call `&foo;`, which passes the
            # current @_ along, and they expect @_ to be empty at the top level. They must not see $env
            sub { package main; do "./$file" }->();
            $error = $@ || (-e "./$file" ? '' : "cannot read $file: $!");
            close STDOUT;
        }
        die $error if $error && !(ref $error && ref $error eq 'PerlDeploy::Exit');

        # CGI output (headers, blank line, body) becomes a PSGI response
        my ($head, $body) = split /\r?\n\r?\n/, $output, 2;
        die "$file did not print CGI headers" unless defined $body;
        my $status = 200;
        my @headers;
        for my $line (split /\r?\n/, $head) {
            my ($name, $value) = $line =~ /^([^:\s]+):\s*(.*)$/ or next;
            if (lc $name eq 'status') { ($status) = $value =~ /^(\d{3})/ }
            else                      { push @headers, $name, $value }
        }
        $status = 302 if $status == 200 && grep { lc eq 'location' } @headers[grep { !($_ % 2) } 0 .. $#headers];
        return [$status, \@headers, [$body]];
    };
}

1;
