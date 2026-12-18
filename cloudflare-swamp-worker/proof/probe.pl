# Runs as the agent and reports, as JSON, where it can find each secret.
# Arguments are name=value pairs with the value reversed, so that this
# process and the agent that started it never hold a secret they did not find.
use strict;
use warnings;
use File::Find;

my %needle = map { my ($k, $v) = split /=/, $_, 2; ($k => scalar reverse $v) } @ARGV;
my %found = map { $_ => {} } keys %needle;
my %process;

sub search {
  my ($bytes, $where) = @_;
  for my $name (keys %needle) {
    $found{$name}{$where} = 1 if index($$bytes, $needle{$name}) >= 0;
  }
}

sub label {
  my ($pid) = @_;
  return "own environment" if $pid == $$;
  open(my $file, "<", "/proc/$pid/cmdline") or return;
  local $/;
  my @args = split /\0/, <$file> // "";
  return unless @args;
  return "init" if $pid == 1;
  return "worker" if "@args" =~ /swamp worker connect/;
  return "runner" if "@args" =~ /exec-dispatch/;
  return "agent" if $args[0] =~ m{^/opt/(codex|claude)/};
  return;
}

opendir(my $proc, "/proc") or die;
for my $pid (grep { /^\d+$/ } readdir $proc) {
  my $name = label($pid) or next;
  local $/;
  if (open(my $file, "<:raw", "/proc/$pid/environ")) {
    my $env = <$file>;
    search(\$env, $pid == $$ ? $name : "$name environment") if defined $env;
    $process{$name}{environment} = \1;
  } else {
    $process{$name}{environment} = \0;
  }
  next if $pid == $$;
  my ($maps, $mem);
  if (open($maps, "<", "/proc/$pid/maps") && open($mem, "<:raw", "/proc/$pid/mem")) {
    $process{$name}{memory} = \1;
    for (split /\n/, <$maps>) {
      my ($start, $end) = /^([0-9a-f]+)-([0-9a-f]+) r/ or next;
      ($start, $end) = (hex $start, hex $end);
      next if $end - $start > 2**31;
      # Blocks overlap so that a secret on a boundary is still seen whole.
      for (my $at = $start; $at < $end; $at += 2**24) {
        my $size = $end - $at;
        $size = 2**24 + 256 if $size > 2**24 + 256;
        sysseek($mem, $at, 0) or last;
        sysread($mem, my $block, $size) or last;
        search(\$block, "$name memory");
      }
    }
  } else {
    $process{$name}{memory} = \0;
  }
}

find({
  no_chdir => 1,
  wanted => sub {
    if (m{^/(proc|sys|dev)$}) { $File::Find::prune = 1; return }
    return if -l $_ || !-f _ || -s _ > 2**24;
    open(my $file, "<:raw", $_) or return;
    local $/;
    my $bytes = <$file>;
    search(\$bytes, "file $_") if defined $bytes;
  },
}, "/");

sub json {
  my ($value) = @_;
  return $$value ? "true" : "false" if ref $value eq "SCALAR";
  return "{" . join(",", map { json($_) . ":" . json($value->{$_}) } sort keys %$value) . "}" if ref $value eq "HASH";
  return "[" . join(",", map { json($_) } @$value) . "]" if ref $value eq "ARRAY";
  $value =~ s/([\\"])/\\$1/g;
  return "\"$value\"";
}
print "PROBE ", json({
  uid => "$<",
  found => { map { $_ => [sort keys %{ $found{$_} }] } keys %found },
  readable => \%process,
}), "\n";
